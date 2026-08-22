"""
main.py

FastAPI backend entry point. Run with:
    uvicorn main:app --reload --port 8000

Every endpoint reads live data from database.json (or an uploaded image at
request time) — nothing here is a hardcoded demo response. Point
SUPPLYLENS_DB_PATH at a different database.json and every endpoint reflects
a different business.
"""

from __future__ import annotations
import shutil
import tempfile
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel

from backend.config import load_config, load_database
from backend.graph.network_builder import DependencyGraphBuilder
from backend.intelligence.inventory_engine import InventoryEngine
from backend.intelligence.sales_analytics import SalesAnalyticsEngine
from backend.risk_engine.scoring import RiskScoringEngine
from backend.risk_engine.simulator import DependencyCollapseSimulator
from backend.risk_engine.ai_agent import AiDecisionAgent

app = FastAPI(title="SupplyLens 360 API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # tighten before production
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Vision models are loaded lazily (only when a vision endpoint is actually
# hit) since ultralytics/easyocr are heavier imports and not every deploy
# needs them at startup (e.g. running only the risk-engine endpoints).
# ---------------------------------------------------------------------------
_yolo_detector = None
_ocr_processor = None


def get_yolo_detector():
    global _yolo_detector
    if _yolo_detector is None:
        from backend.vision.yolo_detector import YoloShelfDetector
        _yolo_detector = YoloShelfDetector()
    return _yolo_detector


def get_ocr_processor():
    global _ocr_processor
    if _ocr_processor is None:
        from backend.vision.ocr_processor import OcrDocumentProcessor
        _ocr_processor = OcrDocumentProcessor()
    return _ocr_processor


class SimulateRequest(BaseModel):
    node_id: str


class PricingRequest(BaseModel):
    product_id: str
    cost_price: float
    candidate_discounts_pct: Optional[list] = None


@app.get("/api/health")
def health():
    return {"service": "SupplyLens 360", "status": "running"}


@app.get("/api/config")
def get_config():
    return load_config()


@app.get("/api/database")
def get_database():
    return load_database()


@app.get("/api/graph")
def get_graph():
    db = load_database()
    builder = DependencyGraphBuilder(db)
    builder.build()
    return builder.to_dict()


@app.get("/api/inventory")
def get_inventory():
    db = load_database()
    engine = InventoryEngine()
    result = engine.run_for_database(db)
    return {
        "stockout_forecasts": [f.__dict__ for f in result["stockout_forecasts"]],
        "discrepancies": [d.__dict__ for d in result["discrepancies"]],
    }


@app.get("/api/sales")
def get_sales():
    db = load_database()
    engine = SalesAnalyticsEngine()
    statuses = engine.run_for_database(db)
    return [s.__dict__ for s in statuses]


@app.get("/api/risk/{product_id}")
def get_risk(product_id: str):
    db = load_database()
    engine = RiskScoringEngine()
    try:
        report = engine.run_for_product(db, product_id)
    except StopIteration:
        raise HTTPException(status_code=404, detail=f"Unknown product_id: {product_id}")
    return {
        "overall_score": report.overall_score,
        "overall_label": report.overall_label,
        "category_risks": [r.__dict__ for r in report.category_risks],
    }


@app.get("/api/risk")
def get_risk_all_products():
    db = load_database()
    engine = RiskScoringEngine()
    out = {}
    for product in db["products"]:
        report = engine.run_for_product(db, product["id"])
        out[product["id"]] = {
            "overall_score": report.overall_score,
            "overall_label": report.overall_label,
            "category_risks": [r.__dict__ for r in report.category_risks],
        }
    return out


@app.post("/api/simulate")
def simulate(req: SimulateRequest):
    db = load_database()
    simulator = DependencyCollapseSimulator(db)
    try:
        impact = simulator.simulate(req.node_id)
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return impact.__dict__


@app.get("/api/recommendations")
def get_recommendations():
    db = load_database()
    agent = AiDecisionAgent()
    recs = agent.daily_priorities(db)
    return [r.__dict__ for r in recs]


@app.post("/api/pricing-advisor")
def pricing_advisor(req: PricingRequest):
    db = load_database()
    product = next((p for p in db["products"] if p["id"] == req.product_id), None)
    if not product:
        raise HTTPException(status_code=404, detail=f"Unknown product_id: {req.product_id}")
    agent = AiDecisionAgent()
    return agent.pricing_advisor(
        product=product,
        cost_price=req.cost_price,
        candidate_discounts_pct=req.candidate_discounts_pct,
    )


@app.post("/api/vision/detect-shelf")
async def detect_shelf(file: UploadFile = File(...)):
    detector = get_yolo_detector()
    with tempfile.NamedTemporaryFile(delete=False, suffix=Path(file.filename).suffix) as tmp:
        shutil.copyfileobj(file.file, tmp)
        tmp_path = tmp.name
    try:
        result = detector.detect(tmp_path)
    finally:
        Path(tmp_path).unlink(missing_ok=True)
    return result.to_dict()


@app.post("/api/vision/extract-invoice")
async def extract_invoice(file: UploadFile = File(...)):
    processor = get_ocr_processor()
    with tempfile.NamedTemporaryFile(delete=False, suffix=Path(file.filename).suffix) as tmp:
        shutil.copyfileobj(file.file, tmp)
        tmp_path = tmp.name
    try:
        result = processor.extract(tmp_path)
    finally:
        Path(tmp_path).unlink(missing_ok=True)
    return result.to_dict()


# ---------------------------------------------------------------------------
# Serve the DependencyLens 360 web frontend (static HTML/CSS/JS) from the
# same process. This mount is registered last so it never shadows the
# /api/* routes above. Visiting "/" serves web/index.html; the JS in
# assets/data.js talks to this same FastAPI server at API_BASE.
# ---------------------------------------------------------------------------
app.mount("/", StaticFiles(directory=str(Path(__file__).resolve().parent / "web"), html=True), name="web")
