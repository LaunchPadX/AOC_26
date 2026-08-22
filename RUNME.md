# SupplyLens 360 / DependencyLens 360 — Combined App

This zip merges the FastAPI backend and the HTML/JS frontend into one app,
served from a single process/port.

## Structure
- `main.py` — FastAPI app. Serves the REST API under `/api/*` AND the
  static web frontend at `/` (mounted from the `web/` folder).
- `backend/` — risk engine, graph builder, inventory/sales intelligence, vision (YOLO/OCR).
- `web/` — the DependencyLens 360 HTML/CSS/JS frontend (index, login, dashboard, etc).
  Its `assets/data.js` also contains a full mirrored copy of the demo data/logic,
  so pages still work even if the backend isn't running — but when the backend
  IS running (this combined app), it calls the live `/api/*` endpoints at
  `http://localhost:8000`.
- `streamlit_frontend/` — optional alternate Streamlit dashboard (was `frontend/`
  in the original backend zip; renamed to avoid clashing with the HTML `web/`
  frontend). Run separately with `streamlit run streamlit_frontend/app.py` if wanted.
- `models/`, `data/` — demo dataset (`database.json`), risk config, trained model artifacts.

## Run it
```bash
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```
Then open http://localhost:8000 in your browser — that's the combined frontend,
talking to the API on the same server.

API docs (Swagger) are auto-available at http://localhost:8000/docs
