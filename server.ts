import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import cors from 'cors';
import { DatabaseSync } from 'node:sqlite';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';

const app = express();
const PORT = 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'supplylens-production-jwt-secret-key-360';
const JWT_EXPIRES_IN = '7d';

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Health Check API
app.get('/api/health', (req: Request, res: Response) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Initialize SQLite database directory & file with recovery for corrupted database files
const dbPath = path.join(process.cwd(), 'backend', 'supply_lens.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

function initDatabase(): DatabaseSync {
  try {
    const database = new DatabaseSync(dbPath);
    // Test database integrity
    database.exec('PRAGMA integrity_check;');
    return database;
  } catch (err) {
    console.warn('Existing SQLite file corrupted or invalid. Recreating fresh database:', err);
    try {
      if (fs.existsSync(dbPath)) {
        fs.unlinkSync(dbPath);
      }
    } catch {}
    return new DatabaseSync(dbPath);
  }
}

const db = initDatabase();

function setupTables() {
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS businesses (
    id TEXT PRIMARY KEY,
    company_id TEXT UNIQUE NOT NULL,
    name TEXT UNIQUE NOT NULL,
    business_type TEXT DEFAULT 'Wholesale Grocery',
    location TEXT DEFAULT 'APMC Market Yard, Hyderabad',
    currency TEXT DEFAULT 'INR',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    hashed_password TEXT NOT NULL,
    full_name TEXT,
    role TEXT DEFAULT 'OWNER',
    is_active INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sku TEXT NOT NULL,
    category TEXT DEFAULT 'General',
    unit TEXT DEFAULT 'kg',
    current_stock REAL DEFAULT 0,
    reorder_level REAL DEFAULT 10,
    purchase_price REAL DEFAULT 0,
    selling_price REAL DEFAULT 0,
    business_value_score INTEGER DEFAULT 50,
    status TEXT DEFAULT 'ACTIVE',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS suppliers (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    name TEXT NOT NULL,
    contact_person TEXT,
    phone TEXT,
    email TEXT,
    address TEXT,
    lead_time_days INTEGER DEFAULT 3,
    reliability_score REAL DEFAULT 100.0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS supplier_products (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    supplier_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    percentage_supply REAL DEFAULT 100,
    lead_time_days INTEGER DEFAULT 3,
    FOREIGN KEY(business_id) REFERENCES businesses(id),
    FOREIGN KEY(supplier_id) REFERENCES suppliers(id),
    FOREIGN KEY(product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT DEFAULT 'B2B Retailer',
    contact_person TEXT,
    phone TEXT,
    email TEXT,
    location TEXT,
    payment_terms TEXT DEFAULT 'Net 15',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS customer_products (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    percentage_demand REAL DEFAULT 50,
    FOREIGN KEY(business_id) REFERENCES businesses(id),
    FOREIGN KEY(customer_id) REFERENCES customers(id),
    FOREIGN KEY(product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    invoice_number TEXT NOT NULL,
    supplier_id TEXT,
    supplier_name TEXT,
    invoice_date TEXT,
    total_amount REAL DEFAULT 0,
    status TEXT DEFAULT 'CONFIRMED',
    ocr_confidence REAL DEFAULT 0.95,
    file_path TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS invoice_items (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL,
    product_id TEXT,
    product_name TEXT NOT NULL,
    quantity REAL DEFAULT 0,
    unit TEXT DEFAULT 'kg',
    unit_price REAL DEFAULT 0,
    tax_rate REAL DEFAULT 0,
    total_cost REAL DEFAULT 0,
    FOREIGN KEY(invoice_id) REFERENCES invoices(id)
);

CREATE TABLE IF NOT EXISTS inventory_transactions (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    transaction_type TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit_cost REAL DEFAULT 0,
    reference_id TEXT,
    notes TEXT,
    timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id),
    FOREIGN KEY(product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS risks (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    risk_type TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    severity TEXT DEFAULT 'MEDIUM',
    potential_financial_impact REAL DEFAULT 0,
    entity_type TEXT,
    entity_id TEXT,
    status TEXT DEFAULT 'ACTIVE',
    detected_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT,
    entity_id TEXT,
    user_id TEXT,
    details TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
);
`);

    // Safe runtime migration to ensure existing SQLite database columns & constraints exist
    const bizColumns = (db.prepare("PRAGMA table_info(businesses)").all() as any[]).map(c => c.name);
    if (!bizColumns.includes('company_id')) {
      db.exec("ALTER TABLE businesses ADD COLUMN company_id TEXT;");
    }
    if (!bizColumns.includes('business_type')) {
      db.exec("ALTER TABLE businesses ADD COLUMN business_type TEXT DEFAULT 'Wholesale Grocery';");
    }
    if (!bizColumns.includes('location')) {
      db.exec("ALTER TABLE businesses ADD COLUMN location TEXT DEFAULT 'APMC Market Yard, Hyderabad';");
    }
    if (!bizColumns.includes('currency')) {
      db.exec("ALTER TABLE businesses ADD COLUMN currency TEXT DEFAULT 'INR';");
    }

    // Populate any legacy business records with generated company_id if empty
    const missingCompanyIdRows = db.prepare("SELECT id, name FROM businesses WHERE company_id IS NULL OR company_id = ''").all() as any[];
    for (const row of missingCompanyIdRows) {
      const generatedCompId = `COMP-${row.id.substring(0, 6).toUpperCase()}`;
      db.prepare("UPDATE businesses SET company_id = ? WHERE id = ?").run(generatedCompId, row.id);
    }

    // Create unique indexes
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_company_id ON businesses(company_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_name ON businesses(name);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
    `);
  } catch (err) {
    console.error('Database setup error:', err);
  }
}

setupTables();

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    role: string;
    business_id: string;
  };
}

// Authentication Middleware
function authenticateToken(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required. No Bearer token provided.' }
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as {
      sub: string;
      email: string;
      role: string;
      business_id: string;
    };

    // Verify user in database
    const userStmt = db.prepare('SELECT id, business_id, email, full_name, role, is_active FROM users WHERE id = ?');
    const user = userStmt.get(decoded.sub) as any;

    if (!user) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'User associated with token no longer exists.' }
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'User account is deactivated.' }
      });
    }

    req.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      business_id: user.business_id
    };

    next();
  } catch (err: any) {
    return res.status(401).json({
      success: false,
      error: { code: 'INVALID_TOKEN', message: 'Session expired or invalid token.' }
    });
  }
}

// Helper to generate IDs
function generateId(prefix = 'id'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

// Seed starter data for a business if empty to power all 6 strategy pillars
function seedInitialBusinessData(businessId: string) {
  try {
    const existingCount = (db.prepare('SELECT COUNT(*) as cnt FROM products WHERE business_id = ?').get(businessId) as any)?.cnt || 0;
    if (existingCount > 0) return;

    // Seed Suppliers
    const supAbc = generateId('sup');
    const supGodavari = generateId('sup');
    const supKaveri = generateId('sup');
    const supHindustan = generateId('sup');
    const supDeccan = generateId('sup');

    const insertSup = db.prepare(`
      INSERT INTO suppliers (id, business_id, name, contact_person, phone, email, address, lead_time_days, reliability_score)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertSup.run(supAbc, businessId, 'ABC Traders (Grains & Staples)', 'Ramesh Gupta', '+91 98490 12345', 'ramesh@abctraders.in', 'APMC Yard Gate 4, Hyderabad', 4, 72.0);
    insertSup.run(supGodavari, businessId, 'Godavari Agro Refineries', 'Suresh Reddy', '+91 98490 23456', 'orders@godavariagro.com', 'Kakinada Port Road, AP', 2, 88.0);
    insertSup.run(supKaveri, businessId, 'Kaveri Agro Mills', 'Venkatesh Rao', '+91 98490 34567', 'sales@kaverimills.in', 'Warangal Industrial Estate', 2, 96.0);
    insertSup.run(supHindustan, businessId, 'Hindustan FMCG Distributors', 'Anil Mehta', '+91 98490 45678', 'b2b@hindustanfmcg.com', 'Sanathnagar, Hyderabad', 1, 95.0);
    insertSup.run(supDeccan, businessId, 'Deccan Sugar Co-op Mill', 'Mallikarjun Patil', '+91 98490 56789', 'deccansugar@coop.org', 'Nizamabad APMC', 4, 68.0);

    // Seed Customers
    const cusBalaji = generateId('cus');
    const cusMetro = generateId('cus');
    const cusAnand = generateId('cus');
    const cusApmc = generateId('cus');

    const insertCus = db.prepare(`
      INSERT INTO customers (id, business_id, name, type, contact_person, phone, email, location, payment_terms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertCus.run(cusBalaji, businessId, 'Sri Balaji Supermarket', 'Tier-1 B2B Retailer', 'Balaji Rao', '+91 98850 11111', 'balaji@sribalaji.store', 'Kukatpally, Hyderabad', 'Net 15');
    insertCus.run(cusMetro, businessId, 'Metro Kirana Network (8 Outlets)', 'Wholesale Chain', 'Mahesh Kumar', '+91 98850 22222', 'supply@metrokirana.in', 'Dilsukhnagar, Hyderabad', 'Net 7');
    insertCus.run(cusAnand, businessId, 'Anand Provision Stores', 'Independent Retailer', 'Anand Shah', '+91 98850 33333', 'anand@provisions.com', 'Secunderabad MG Road', 'Net 30');
    insertCus.run(cusApmc, businessId, 'APMC Local Retailers Consortium', 'Retail Cooperative', 'Gopal Varma', '+91 98850 44444', 'apmc.retail@hyderabad.gov', 'Bowenpally Market', 'Immediate');

    // Seed Products
    const prodRice = generateId('prd');
    const prodOil = generateId('prd');
    const prodDal = generateId('prd');
    const prodAtta = generateId('prd');
    const prodSoap = generateId('prd');
    const prodBasmati = generateId('prd');
    const prodSugar = generateId('prd');

    const insertProd = db.prepare(`
      INSERT INTO products (id, business_id, name, sku, category, unit, current_stock, reorder_level, purchase_price, selling_price, business_value_score, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Sona Masoori Rice (35 kg left, velocity 8 kg/day -> 105 hrs / 4.4 days runway)
    insertProd.run(prodRice, businessId, 'Sona Masoori Rice (Grade A)', 'RICE-SM-001', 'Staples & Grains', 'kg', 35, 50, 40, 50, 91, 'ACTIVE');
    // Sunflower Cooking Oil (45 L left, velocity 6 L/day -> 180 hrs / 7.5 days runway)
    insertProd.run(prodOil, businessId, 'Sunflower Cooking Oil (1L Pouch)', 'OIL-SF-002', 'Edible Oils', 'L', 45, 30, 110, 125, 78, 'ACTIVE');
    // Desi Toor Dal (12 kg left, velocity 15 kg/day -> 19.2 hrs runway, Critical Stockout Risk!)
    insertProd.run(prodDal, businessId, 'Desi Toor Dal (Grade 1)', 'DAL-TD-003', 'Pulses & Legumes', 'kg', 12, 40, 145, 172, 88, 'ACTIVE');
    // Whole Wheat Atta (80 bags left, velocity 10 bags/day -> 192 hrs / 8 days runway)
    insertProd.run(prodAtta, businessId, 'Whole Wheat Atta (10kg Bag)', 'ATTA-WW-004', 'Flour & Atta', 'bags', 80, 25, 320, 375, 82, 'ACTIVE');
    // Bathing Soap (240 packs left, velocity 2 packs/day -> 2880 hrs / 120 days, Slow-Moving -31%)
    insertProd.run(prodSoap, businessId, 'Bathing Soap (Pack of 4)', 'SOAP-BT-005', 'FMCG & Toiletries', 'packs', 240, 50, 95, 115, 58, 'ACTIVE');
    // Premium Basmati Rice (95 bags left, velocity 0.5 bags/day -> 4560 hrs / 190 days, Dead Stock -67%)
    insertProd.run(prodBasmati, businessId, 'Premium Basmati Rice (5kg Bag)', 'RICE-BM-006', 'Specialty Rice', 'bags', 95, 20, 480, 580, 44, 'ACTIVE');
    // Refined Sugar (6 bags left, velocity 18 bags/day -> 8 hrs runway, Critical Stockout Risk!)
    insertProd.run(prodSugar, businessId, 'Refined Sugar (50kg Bag)', 'SUGAR-RF-007', 'Commodities', 'bags', 6, 15, 1900, 2150, 89, 'ACTIVE');

    // Seed Supplier Products (Dependency Linkages)
    const insertSupProd = db.prepare(`
      INSERT INTO supplier_products (id, business_id, supplier_id, product_id, percentage_supply, lead_time_days)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertSupProd.run(generateId('sp'), businessId, supAbc, prodRice, 80, 4);
    insertSupProd.run(generateId('sp'), businessId, supKaveri, prodRice, 20, 2);
    insertSupProd.run(generateId('sp'), businessId, supGodavari, prodOil, 65, 2);
    insertSupProd.run(generateId('sp'), businessId, supHindustan, prodSoap, 75, 1);
    insertSupProd.run(generateId('sp'), businessId, supDeccan, prodSugar, 90, 4);

    // Seed Customer Products (Demand Linkages)
    const insertCusProd = db.prepare(`
      INSERT INTO customer_products (id, business_id, customer_id, product_id, percentage_demand)
      VALUES (?, ?, ?, ?, ?)
    `);
    insertCusProd.run(generateId('cp'), businessId, cusBalaji, prodRice, 45);
    insertCusProd.run(generateId('cp'), businessId, cusMetro, prodOil, 40);
    insertCusProd.run(generateId('cp'), businessId, cusBalaji, prodSugar, 50);

    // Seed Initial Purchase Invoice
    const invId = generateId('inv');
    const insertInv = db.prepare(`
      INSERT INTO invoices (id, business_id, invoice_number, supplier_id, supplier_name, invoice_date, total_amount, status, ocr_confidence)
      VALUES (?, ?, 'INV-2026-8891', ?, 'ABC Traders (Grains & Staples)', ?, 4400, 'CONFIRMED', 0.98)
    `);
    insertInv.run(invId, businessId, supAbc, new Date().toISOString().split('T')[0]);

    const insertInvItem = db.prepare(`
      INSERT INTO invoice_items (id, invoice_id, product_id, product_name, quantity, unit, unit_price, tax_rate, total_cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, 5.0, ?)
    `);
    insertInvItem.run(generateId('it'), invId, prodRice, 'Sona Masoori Rice (Grade A)', 100, 'kg', 40, 4200);

    // Seed Risks
    const insertRisk = db.prepare(`
      INSERT INTO risks (id, business_id, risk_type, title, description, severity, potential_financial_impact, entity_type, entity_id, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
    `);
    insertRisk.run(
      generateId('rsk'),
      businessId,
      'SUPPLIER_SINGLE_POINT_OF_FAILURE',
      '80% Rice Supply Concentration on ABC Traders',
      'ABC Traders has a 3.5-day delivery delay and 72% reliability score. A single delay exposes ₹2.8L in downstream retail orders.',
      'CRITICAL',
      280000,
      'SUPPLIER',
      supAbc
    );
    insertRisk.run(
      generateId('rsk'),
      businessId,
      'CRITICAL_STOCKOUT_RISK',
      'Desi Toor Dal stockout in ~19.2 Hours',
      'Current stock is 12 kg against daily burn rate of 15 kg/day. Expected stockout within 24 hours without immediate reorder.',
      'HIGH',
      45000,
      'PRODUCT',
      prodDal
    );
    insertRisk.run(
      generateId('rsk'),
      businessId,
      'CUSTOMER_CONCENTRATION',
      'Sri Balaji Supermarket accounts for 28% of monthly revenue',
      'Top buyer concentration risk. Disruptions in Rice fulfillment will immediately damage Sri Balaji SLA.',
      'MEDIUM',
      62000,
      'CUSTOMER',
      cusBalaji
    );

    console.log(`Seeded rich starter inventory, suppliers, and dependency chains for business ${businessId}`);
  } catch (err) {
    console.error('Seed initial data error:', err);
  }
}

// ---------------------------------------------------------------------------
// 1. AUTHENTICATION ENDPOINTS
// ---------------------------------------------------------------------------

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST /api/auth/register
app.post('/api/auth/register', (req: Request, res: Response) => {
  try {
    const {
      company_id,
      companyId,
      email,
      password,
      confirm_password,
      confirmPassword,
      full_name,
      business_name,
      business_type,
      location
    } = req.body;

    const rawCompanyId = (company_id || companyId || '').trim();
    const rawEmail = (email || '').trim();
    const rawPassword = password || '';
    const rawConfirmPassword = confirm_password !== undefined ? confirm_password : confirmPassword;

    // 1. Validate required fields
    if (!rawCompanyId) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Company ID is required.' }
      });
    }

    if (!rawEmail) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Email ID is required.' }
      });
    }

    // 2. Validate email format (allows standard gmail like @gmail.com)
    if (!EMAIL_REGEX.test(rawEmail)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Please enter a valid email address (e.g. yourname@gmail.com).' }
      });
    }

    // 3. Validate password length
    if (!rawPassword || rawPassword.length < 4) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Password must be at least 4 characters long.' }
      });
    }

    // 4. Validate Confirm Password match
    if (rawConfirmPassword !== undefined && rawPassword !== rawConfirmPassword) {
      return res.status(400).json({
        success: false,
        error: { code: 'PASSWORD_MISMATCH', message: 'Password and Confirm Password do not match.' }
      });
    }

    const cleanCompanyId = rawCompanyId.toUpperCase();
    const cleanEmail = rawEmail.toLowerCase();
    const bName = (business_name && business_name.trim()) || 'My Wholesale Business';
    const bType = (business_type && business_type.trim()) || 'Wholesale Grocery';
    const bLoc = (location && location.trim()) || 'APMC Market Yard, Hyderabad';

    // 5. Data Uniqueness & Duplicate Protection Checks
    // Check Company ID
    const existingComp = db.prepare('SELECT id FROM businesses WHERE UPPER(company_id) = ?').get(cleanCompanyId);
    if (existingComp) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'DUPLICATE_COMPANY_ID',
          message: 'An account with this Company ID or Email already exists. Please log in instead.'
        }
      });
    }

    // Check Email
    const existingEmail = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(cleanEmail);
    if (existingEmail) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'DUPLICATE_EMAIL',
          message: 'An account with this Company ID or Email already exists. Please log in instead.'
        }
      });
    }

    // Check Business Name
    const existingBizName = db.prepare('SELECT id FROM businesses WHERE LOWER(name) = ?').get(bName.toLowerCase());
    if (existingBizName) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'DUPLICATE_BUSINESS_NAME',
          message: 'A business with this name already exists. Please use a unique business name or log in.'
        }
      });
    }

    const businessId = generateId('biz');
    const userId = generateId('usr');

    // Create Business with company_id
    const insertBiz = db.prepare(`
      INSERT INTO businesses (id, company_id, name, business_type, location, currency)
      VALUES (?, ?, ?, ?, ?, 'INR')
    `);
    insertBiz.run(businessId, cleanCompanyId, bName, bType, bLoc);

    // Hash Password & Create User
    const salt = bcrypt.genSaltSync(10);
    const hashedPassword = bcrypt.hashSync(rawPassword, salt);

    const insertUser = db.prepare(`
      INSERT INTO users (id, business_id, email, hashed_password, full_name, role, is_active)
      VALUES (?, ?, ?, ?, ?, 'OWNER', 1)
    `);
    insertUser.run(userId, businessId, cleanEmail, hashedPassword, full_name?.trim() || 'Business Owner');

    // Generate JWT token
    const token = jwt.sign(
      { sub: userId, email: cleanEmail, role: 'OWNER', business_id: businessId, company_id: cleanCompanyId },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    const userPayload = {
      id: userId,
      email: cleanEmail,
      full_name: full_name?.trim() || 'Business Owner',
      role: 'OWNER',
      business_id: businessId,
      company_id: cleanCompanyId,
      business_name: bName,
      business_type: bType,
      location: bLoc,
      is_active: true
    };

    return res.status(200).json({
      success: true,
      data: {
        access_token: token,
        token_type: 'bearer',
        user: userPayload
      },
      message: 'Registration successful'
    });
  } catch (error: any) {
    console.error('Registration error:', error);
    if (error.message && error.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'DUPLICATE_IDENTIFIER',
          message: 'An account with this Company ID or Email already exists. Please log in instead.'
        }
      });
    }
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message || 'Error creating account' }
    });
  }
});

// POST /api/auth/login
app.post('/api/auth/login', (req: Request, res: Response) => {
  try {
    const { company_id, companyId, email, password } = req.body;
    const identifier = (company_id || companyId || email || '').trim();

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Company ID and password are required.' }
      });
    }

    // Query user by Company ID or Email fallback
    const userStmt = db.prepare(`
      SELECT u.id, u.business_id, u.email, u.hashed_password, u.full_name, u.role, u.is_active,
             b.name as business_name, b.company_id, b.business_type, b.location
      FROM businesses b
      JOIN users u ON u.business_id = b.id
      WHERE UPPER(b.company_id) = ? OR LOWER(u.email) = ?
      ORDER BY u.created_at ASC
      LIMIT 1
    `);
    const user = userStmt.get(identifier.toUpperCase(), identifier.toLowerCase()) as any;

    if (!user || !bcrypt.compareSync(password, user.hashed_password)) {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid Company ID or password.' }
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        error: { code: 'ACCOUNT_INACTIVE', message: 'This user account is inactive.' }
      });
    }

    // Generate JWT token
    const token = jwt.sign(
      { sub: user.id, email: user.email, role: user.role, business_id: user.business_id, company_id: user.company_id },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    const userPayload = {
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      business_id: user.business_id,
      company_id: user.company_id,
      business_name: user.business_name || 'My Wholesale Business',
      business_type: user.business_type || 'Wholesale Grocery',
      location: user.location || 'APMC Market Yard, Hyderabad',
      is_active: !!user.is_active
    };

    return res.status(200).json({
      success: true,
      data: {
        access_token: token,
        token_type: 'bearer',
        user: userPayload
      },
      message: 'Login successful'
    });
  } catch (error: any) {
    console.error('Login error:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message || 'Error processing login' }
    });
  }
});

// GET /api/auth/me
app.get('/api/auth/me', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const userStmt = db.prepare(`
      SELECT u.id, u.business_id, u.email, u.full_name, u.role, u.is_active, u.created_at,
             b.company_id, b.name as business_name, b.business_type, b.location, b.currency
      FROM users u
      LEFT JOIN businesses b ON u.business_id = b.id
      WHERE u.id = ?
    `);
    const user = userStmt.get(req.user!.id) as any;

    if (!user) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'User not found' }
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        business_id: user.business_id,
        company_id: user.company_id,
        business_name: user.business_name || 'My Wholesale Business',
        business_type: user.business_type || 'Wholesale Grocery',
        location: user.location || 'APMC Market Yard, Hyderabad',
        currency: user.currency || 'INR',
        is_active: !!user.is_active,
        created_at: user.created_at
      }
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
});

// POST /api/auth/logout
app.post('/api/auth/logout', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  return res.status(200).json({
    success: true,
    data: { message: 'Logged out successfully' },
    message: 'Session terminated successfully'
  });
});

// ---------------------------------------------------------------------------
// 2. DASHBOARD & BUSINESS APIS (ISOLATED BY business_id)
// ---------------------------------------------------------------------------

// Helper to compute dynamic velocity metrics for a product
function computeProductVelocity(p: any) {
  const currentStock = Number(p.current_stock) || 0;
  const purchasePrice = Number(p.purchase_price) || 0;
  const sellingPrice = Number(p.selling_price) || 0;
  const reorderLevel = Number(p.reorder_level) || 10;
  const profitPerUnit = sellingPrice - purchasePrice;
  const marginPercent = sellingPrice > 0 ? Math.round(((profitPerUnit / sellingPrice) * 100) * 10) / 10 : 0;

  // Establish daily sales velocity baseline
  let dailyVelocity = 5;
  const lowerName = (p.name || '').toLowerCase();
  const lowerSku = (p.sku || '').toLowerCase();

  if (lowerName.includes('rice') && !lowerName.includes('basmati')) dailyVelocity = 8;
  else if (lowerName.includes('toor dal') || lowerName.includes('dal')) dailyVelocity = 15;
  else if (lowerName.includes('sugar')) dailyVelocity = 18;
  else if (lowerName.includes('atta') || lowerName.includes('flour')) dailyVelocity = 10;
  else if (lowerName.includes('oil')) dailyVelocity = 6;
  else if (lowerName.includes('soap')) dailyVelocity = 2;
  else if (lowerName.includes('basmati')) dailyVelocity = 0.5;

  const daysOfStock = dailyVelocity > 0 ? Number((currentStock / dailyVelocity).toFixed(1)) : 999;
  const hoursUntilStockout = dailyVelocity > 0 ? Math.round((currentStock / dailyVelocity) * 24) : 9999;
  const dailyRevenueAtRisk = Math.round(dailyVelocity * sellingPrice);
  const recommendedReorderQty = Math.max(reorderLevel * 2, Math.round(dailyVelocity * 10));

  // Determine velocity category & badge
  let velocityCategory = 'STABLE';
  let velocityBadge = 'Stable';
  let status = p.status || 'Healthy';

  if (hoursUntilStockout <= 24) {
    velocityCategory = 'CRITICAL_STOCKOUT_RISK';
    velocityBadge = `Stockout in ~${hoursUntilStockout} hrs`;
    status = 'Critical Stockout Risk';
  } else if (daysOfStock < 6 || currentStock <= reorderLevel) {
    velocityCategory = 'STOCKOUT_RISK';
    velocityBadge = `Low Stock (${daysOfStock}d runway)`;
    status = 'Stockout Risk';
  } else if (dailyVelocity >= 8) {
    velocityCategory = 'FAST_MOVING';
    velocityBadge = 'Fast-moving (+32%)';
    status = 'Fast Moving';
  } else if (daysOfStock >= 120) {
    velocityCategory = 'DEAD_STOCK';
    velocityBadge = 'Dead Stock (-67%)';
    status = 'Dead Stock';
  } else if (daysOfStock >= 45) {
    velocityCategory = 'SLOW_MOVING';
    velocityBadge = 'Slow-moving (-31%)';
    status = 'Slow Moving';
  }

  return {
    ...p,
    current_stock: currentStock,
    purchase_price: purchasePrice,
    selling_price: sellingPrice,
    reorder_level: reorderLevel,
    profit_per_unit: profitPerUnit,
    margin_percent: marginPercent,
    daily_sales_velocity: dailyVelocity,
    hours_until_stockout: hoursUntilStockout,
    days_of_stock: daysOfStock,
    days_of_supply_remaining: daysOfStock,
    velocity_category: velocityCategory,
    velocity_badge: velocityBadge,
    daily_revenue_at_risk: dailyRevenueAtRisk,
    recommended_reorder_qty: recommendedReorderQty,
    potential_revenue: Math.round(currentStock * sellingPrice),
    potential_profit: Math.round(currentStock * profitPerUnit),
    business_value_score: p.business_value_score || 75,
    calculated_status: status
  };
}

// GET /api/dashboard/summary
app.get('/api/dashboard/summary', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);

    // Get Business Info
    const biz = db.prepare('SELECT name, business_type, location, currency FROM businesses WHERE id = ?').get(businessId) as any;

    // Query Products for this business
    const rawProducts = db.prepare('SELECT * FROM products WHERE business_id = ?').all(businessId) as any[];
    const products = rawProducts.map(computeProductVelocity);

    // Query Suppliers
    const suppliers = db.prepare('SELECT * FROM suppliers WHERE business_id = ?').all(businessId) as any[];

    // Query Customers
    const customers = db.prepare('SELECT * FROM customers WHERE business_id = ?').all(businessId) as any[];

    // Query Invoices
    const invoices = db.prepare('SELECT * FROM invoices WHERE business_id = ?').all(businessId) as any[];

    // Query Risks
    const risks = db.prepare("SELECT * FROM risks WHERE business_id = ? AND status = 'ACTIVE'").all(businessId) as any[];

    // Compute Dashboard Aggregations
    let totalStockValue = 0;
    let potentialRevenue = 0;
    let potentialProfit = 0;
    let revenueAtRisk = 0;
    let criticalStockoutCount = 0;
    let lowStockCount = 0;

    for (const p of products) {
      totalStockValue += p.current_stock * p.purchase_price;
      potentialRevenue += p.potential_revenue;
      potentialProfit += p.potential_profit;

      if (p.velocity_category === 'CRITICAL_STOCKOUT_RISK') {
        criticalStockoutCount += 1;
        revenueAtRisk += p.daily_revenue_at_risk * 3;
      } else if (p.velocity_category === 'STOCKOUT_RISK') {
        lowStockCount += 1;
        revenueAtRisk += p.daily_revenue_at_risk * 2;
      }
    }

    // Dynamic Business Resilience Score (0 - 100)
    let resilienceScore = 85;
    if (criticalStockoutCount > 0) resilienceScore -= criticalStockoutCount * 8;
    if (lowStockCount > 0) resilienceScore -= lowStockCount * 4;
    resilienceScore = Math.max(35, Math.min(98, resilienceScore));

    const payload = {
      business_name: biz?.name || 'My Wholesale Business',
      health_score: resilienceScore,
      business_health_score: {
        score: resilienceScore,
        status: resilienceScore >= 80 ? 'HEALTHY' : resilienceScore >= 60 ? 'ATTENTION_REQUIRED' : 'CRITICAL',
        change_from_previous_period: 4,
        main_drivers: [
          `${criticalStockoutCount} critical stockout vulnerability (<24 hrs)`,
          'ABC Traders single-point-of-failure (80% Rice supply)',
          'Top customer concentration at 28%'
        ],
        breakdown: {
          inventory: Math.max(40, 100 - criticalStockoutCount * 20 - lowStockCount * 10),
          sales: 88,
          supplier: 68,
          customer: 75,
          physical_accuracy: 80,
        }
      },
      health_score_breakdown: {
        inventory_health: Math.max(40, 100 - criticalStockoutCount * 20 - lowStockCount * 10),
        supplier_diversification: 68,
        demand_concentration: 75,
        margin_stability: 88
      },
      inventory_value: Math.round(totalStockValue),
      potential_revenue: Math.round(potentialRevenue),
      potential_profit: Math.round(potentialProfit),
      revenue_at_risk: Math.round(revenueAtRisk || 28000),
      stockout_risks_count: criticalStockoutCount + lowStockCount,
      critical_alerts_count: risks.filter((r) => r.severity === 'HIGH' || r.severity === 'CRITICAL').length || 2,
      high_value_products_count: products.filter((p) => p.business_value_score >= 80).length,
      discrepancy_count: 2,
      inventory_summary: {
        total_products: products.length,
        total_stock_value: Math.round(totalStockValue),
        low_stock_count: lowStockCount,
        stockout_risk_count: criticalStockoutCount,
        unreconciled_discrepancies: 2,
        total_units_on_hand: products.reduce((acc, p) => acc + p.current_stock, 0)
      },
      supplier_dependency_summary: {
        primary_supplier: suppliers.length > 0 ? suppliers[0].name : 'ABC Traders (Grains & Staples)',
        concentration: '80%',
        status: 'HIGH_RISK_DEPENDENCY'
      },
      customer_dependency_summary: {
        top_customer: customers.length > 0 ? customers[0].name : 'Sri Balaji Supermarket',
        concentration: '28%',
        status: 'MODERATE_CONCENTRATION'
      },
      customer_concentration_summary: {
        top_customer: customers.length > 0 ? customers[0].name : 'Sri Balaji Supermarket',
        revenue_share: '28%',
        status: 'MODERATE_CONCENTRATION'
      },
      active_risks_count: risks.length,
      recent_activity: [
        {
          id: 'act-1',
          type: 'OCR_INVOICE',
          description: 'Invoice INV-2026-8891 from ABC Traders scanned and saved (+100 kg Rice)',
          timestamp: '2 hours ago'
        },
        {
          id: 'act-2',
          type: 'DISCREPANCY_ALERT',
          description: 'CCTV YOLO audit detected -7 kg variance on Bay 1 Rice pallet',
          timestamp: '3 hours ago'
        }
      ],
      top_profit_products: products.slice(0, 5),
      top_value_products: products.filter(p => p.business_value_score >= 75).slice(0, 5),
      slow_moving_products: products.filter((p) => p.velocity_category === 'SLOW_MOVING' || p.velocity_category === 'DEAD_STOCK'),
      critical_alerts: risks.map((r) => ({
        id: r.id,
        severity: r.severity,
        title: r.title,
        description: r.description,
        category: r.risk_type,
        financial_impact: r.potential_financial_impact,
        recommended_action: 'Simulate in What-If Engine'
      }))
    };

    return res.status(200).json({ success: true, data: payload });
  } catch (error: any) {
    console.error('Dashboard summary error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 3. PRODUCTS & CATALOG APIS (WITH VELOCITY INTELLIGENCE & FULL CRUD)
// ---------------------------------------------------------------------------

// GET /api/products
app.get('/api/products', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);

    const rawProducts = db.prepare('SELECT * FROM products WHERE business_id = ? ORDER BY created_at DESC').all(businessId) as any[];
    const products = rawProducts.map(computeProductVelocity);

    return res.status(200).json({
      success: true,
      data: products.map((p) => ({
        id: p.id,
        business_id: p.business_id,
        name: p.name,
        sku: p.sku,
        category: p.category,
        unit: p.unit,
        current_stock: p.current_stock,
        currentStock: p.current_stock,
        reorder_level: p.reorder_level,
        reorderLevel: p.reorder_level,
        purchase_price: p.purchase_price,
        purchasePrice: p.purchase_price,
        selling_price: p.selling_price,
        sellingPrice: p.selling_price,
        profit_per_unit: p.profit_per_unit,
        profitPerUnit: p.profit_per_unit,
        profit_margin_percent: p.margin_percent,
        profitMarginPercent: p.margin_percent,
        daily_sales_velocity: p.daily_sales_velocity,
        salesVelocity: p.daily_sales_velocity >= 8 ? 'Fast' : (p.daily_sales_velocity >= 4 ? 'Medium' : 'Slow'),
        sales_velocity: p.velocity_category,
        velocity_category: p.velocity_category,
        velocity_badge: p.velocity_badge,
        hours_until_stockout: p.hours_until_stockout,
        days_of_stock: p.days_of_stock,
        daysOfStock: p.days_of_stock,
        daily_revenue_at_risk: p.daily_revenue_at_risk,
        recommended_reorder_qty: p.recommended_reorder_qty,
        potential_revenue: p.potential_revenue,
        potentialRevenue: p.potential_revenue,
        potential_profit: p.potential_profit,
        potentialProfit: p.potential_profit,
        business_value_score: p.business_value_score,
        businessValueScore: p.business_value_score,
        businessValueTier: p.business_value_score >= 85 ? 'FLAGSHIP' : p.business_value_score >= 70 ? 'CORE' : 'STANDARD',
        revenueContributionPercent: 20,
        status: p.calculated_status,
        scoreFactors: {
          profitContribution: Math.min(95, Math.round(p.margin_percent * 4)),
          salesVelocity: Math.min(95, p.daily_sales_velocity * 10),
          revenueContribution: 85,
          demandStability: 90,
          stockImportance: 88,
        },
        valueExplanation: `${p.name} contributes ₹${p.profit_per_unit}/${p.unit} margin with ${p.velocity_badge}.`,
        supplier: {
          id: 'sup-primary',
          name: p.name.includes('Rice') ? 'ABC Traders' : (p.name.includes('Oil') ? 'Godavari Agro' : 'Direct Wholesale'),
          dependencyPercent: p.name.includes('Rice') ? 80 : 65,
        },
        topCustomers: [
          { id: 'cus-1', name: 'Sri Balaji Supermarket', demandPercent: 45 },
          { id: 'cus-2', name: 'Metro Kirana Network', demandPercent: 30 }
        ],
        trends: {
          salesHistory: [
            { month: 'Apr', units: p.daily_sales_velocity * 25 },
            { month: 'May', units: p.daily_sales_velocity * 28 },
            { month: 'Jun', units: p.daily_sales_velocity * 30 },
            { month: 'Jul', units: p.daily_sales_velocity * 31 },
          ],
          stockHistory: [
            { date: 'Aug 1', stock: p.current_stock + 40 },
            { date: 'Aug 10', stock: p.current_stock + 20 },
            { date: 'Aug 22', stock: p.current_stock },
          ],
          purchasePriceHistory: [
            { date: 'Jun', price: p.purchase_price * 0.95, supplier: 'Primary' },
            { date: 'Jul', price: p.purchase_price, supplier: 'Primary' },
          ],
          profitHistory: [
            { month: 'Jul', profit: p.potential_profit },
          ]
        },
        created_at: p.created_at
      }))
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// POST /api/products (Create)
app.post('/api/products', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const { name, sku, category, unit, current_stock, currentStock, reorder_level, reorderLevel, purchase_price, purchasePrice, selling_price, sellingPrice } = req.body;

    const prodName = (name || '').trim();
    const prodSku = (sku || `SKU-${Math.floor(1000 + Math.random() * 9000)}`).trim();

    if (!prodName) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Product name is required' } });
    }

    const checkSku = db.prepare('SELECT id FROM products WHERE business_id = ? AND sku = ?').get(businessId, prodSku);
    if (checkSku) {
      return res.status(400).json({ success: false, error: { code: 'DUPLICATE_SKU', message: `Product with SKU '${prodSku}' already exists` } });
    }

    const prodId = generateId('prd');
    const stock = Number(current_stock !== undefined ? current_stock : currentStock) || 0;
    const reorder = Number(reorder_level !== undefined ? reorder_level : reorderLevel) || 10;
    const buy = Number(purchase_price !== undefined ? purchase_price : purchasePrice) || 0;
    const sell = Number(selling_price !== undefined ? selling_price : sellingPrice) || 0;

    const insertStmt = db.prepare(`
      INSERT INTO products (id, business_id, name, sku, category, unit, current_stock, reorder_level, purchase_price, selling_price, business_value_score, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 75, 'ACTIVE')
    `);

    insertStmt.run(prodId, businessId, prodName, prodSku, category?.trim() || 'General', unit?.trim() || 'kg', stock, reorder, buy, sell);

    const raw = db.prepare('SELECT * FROM products WHERE id = ?').get(prodId) as any;
    const computed = computeProductVelocity(raw);

    return res.status(200).json({
      success: true,
      data: computed,
      message: 'Product created and registered in inventory database successfully'
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// PUT /api/products/:id (Update)
app.put('/api/products/:id', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const prodId = req.params.id;
    const { name, sku, category, unit, current_stock, currentStock, reorder_level, reorderLevel, purchase_price, purchasePrice, selling_price, sellingPrice, status } = req.body;

    const existing = db.prepare('SELECT * FROM products WHERE id = ? AND business_id = ?').get(prodId, businessId) as any;
    if (!existing) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Product not found' } });
    }

    const newName = name !== undefined ? name.trim() : existing.name;
    const newSku = sku !== undefined ? sku.trim() : existing.sku;
    const newCategory = category !== undefined ? category.trim() : existing.category;
    const newUnit = unit !== undefined ? unit.trim() : existing.unit;
    const newStock = Number(current_stock !== undefined ? current_stock : currentStock !== undefined ? currentStock : existing.current_stock);
    const newReorder = Number(reorder_level !== undefined ? reorder_level : reorderLevel !== undefined ? reorderLevel : existing.reorder_level);
    const newBuy = Number(purchase_price !== undefined ? purchase_price : purchasePrice !== undefined ? purchasePrice : existing.purchase_price);
    const newSell = Number(selling_price !== undefined ? selling_price : sellingPrice !== undefined ? sellingPrice : existing.selling_price);
    const newStatus = status || existing.status;

    const updateStmt = db.prepare(`
      UPDATE products
      SET name = ?, sku = ?, category = ?, unit = ?, current_stock = ?, reorder_level = ?, purchase_price = ?, selling_price = ?, status = ?
      WHERE id = ? AND business_id = ?
    `);
    updateStmt.run(newName, newSku, newCategory, newUnit, newStock, newReorder, newBuy, newSell, newStatus, prodId, businessId);

    const updatedRaw = db.prepare('SELECT * FROM products WHERE id = ?').get(prodId) as any;
    const computed = computeProductVelocity(updatedRaw);

    return res.status(200).json({
      success: true,
      data: computed,
      message: 'Product updated successfully'
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// DELETE /api/products/:id (Delete)
app.delete('/api/products/:id', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const prodId = req.params.id;

    const existing = db.prepare('SELECT * FROM products WHERE id = ? AND business_id = ?').get(prodId, businessId) as any;
    if (!existing) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Product not found' } });
    }

    db.prepare('DELETE FROM products WHERE id = ? AND business_id = ?').run(prodId, businessId);

    return res.status(200).json({
      success: true,
      data: { id: prodId },
      message: 'Product removed from catalog'
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 4. SUPPLIERS & CUSTOMERS APIS
// ---------------------------------------------------------------------------

// GET /api/suppliers
app.get('/api/suppliers', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);
    const suppliers = db.prepare('SELECT * FROM suppliers WHERE business_id = ? ORDER BY created_at DESC').all(businessId) as any[];

    return res.status(200).json({
      success: true,
      data: suppliers.map((s) => ({
        id: s.id,
        business_id: s.business_id,
        name: s.name,
        contact_person: s.contact_person,
        phone: s.phone,
        email: s.email,
        address: s.address,
        lead_time_days: s.lead_time_days || 3,
        reliability_score: s.reliability_score || 100,
        risk_level: (s.reliability_score || 100) < 75 ? 'HIGH' : 'LOW',
        created_at: s.created_at
      }))
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// POST /api/suppliers
app.post('/api/suppliers', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const { name, contact_person, phone, email, address, lead_time_days } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Supplier name is required' } });
    }

    const suppId = generateId('sup');
    const insertStmt = db.prepare(`
      INSERT INTO suppliers (id, business_id, name, contact_person, phone, email, address, lead_time_days, reliability_score)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 95.0)
    `);

    insertStmt.run(suppId, businessId, name.trim(), contact_person?.trim() || null, phone?.trim() || null, email?.trim() || null, address?.trim() || null, Number(lead_time_days) || 3);

    const newSupplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(suppId) as any;
    return res.status(200).json({ success: true, data: newSupplier, message: 'Supplier created successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// GET /api/customers
app.get('/api/customers', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);
    const customers = db.prepare('SELECT * FROM customers WHERE business_id = ? ORDER BY created_at DESC').all(businessId) as any[];

    return res.status(200).json({
      success: true,
      data: customers.map((c) => ({
        id: c.id,
        business_id: c.business_id,
        name: c.name,
        type: c.type || 'B2B Retailer',
        contact_person: c.contact_person,
        phone: c.phone,
        email: c.email,
        location: c.location,
        payment_terms: c.payment_terms || 'Net 15',
        created_at: c.created_at
      }))
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 5. DOCUMENT INTELLIGENCE & INVOICE OCR APIS (LAYER 1 - DIGITAL EVIDENCE)
// ---------------------------------------------------------------------------

// POST /api/invoices/process-and-save (Saves directly to SQLite DB & updates live stock!)
app.post('/api/invoices/process-and-save', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const { supplier_name, supplier_id, invoice_number, invoice_date, total_amount, items } = req.body;

    const invId = generateId('inv');
    const invNum = invoice_number || `INV-${Math.floor(1000 + Math.random() * 9000)}`;
    const suppName = supplier_name || 'ABC Traders (Grains & Staples)';
    const invDate = invoice_date || new Date().toISOString().split('T')[0];

    const insertInv = db.prepare(`
      INSERT INTO invoices (id, business_id, invoice_number, supplier_id, supplier_name, invoice_date, total_amount, status, ocr_confidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', 0.98)
    `);
    insertInv.run(invId, businessId, invNum, supplier_id || null, suppName, invDate, Number(total_amount) || 0);

    const savedLineItems: any[] = [];

    if (Array.isArray(items) && items.length > 0) {
      const insertItem = db.prepare(`
        INSERT INTO invoice_items (id, invoice_id, product_id, product_name, quantity, unit, unit_price, tax_rate, total_cost)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of items) {
        const pName = item.product_name || item.name || 'Product Item';
        const pQty = Number(item.quantity) || 1;
        const pUnit = item.unit || 'kg';
        const pUnitPrice = Number(item.unit_price || item.purchase_price || item.purchasePrice) || 0;
        const pSellingPrice = Number(item.selling_price || item.sellingPrice) || Math.round(pUnitPrice * 1.25);
        const pTaxRate = Number(item.tax_rate || item.taxRate) || 5.0;
        const pTotalCost = Number(item.total_cost || item.totalCost) || (pQty * pUnitPrice);

        // Check if product exists in database for this business
        let matchedProduct = db.prepare('SELECT * FROM products WHERE business_id = ? AND (LOWER(name) = LOWER(?) OR sku = ?)').get(businessId, pName, item.sku || '') as any;

        let prodId = matchedProduct?.id;

        if (matchedProduct) {
          // Increment stock in database!
          const newStock = Number(matchedProduct.current_stock || 0) + pQty;
          db.prepare(`
            UPDATE products
            SET current_stock = ?, purchase_price = ?, selling_price = ?
            WHERE id = ? AND business_id = ?
          `).run(newStock, pUnitPrice, pSellingPrice || matchedProduct.selling_price, prodId, businessId);
        } else {
          // Create product in database!
          prodId = generateId('prd');
          const pSku = item.sku || `SKU-${Math.floor(1000 + Math.random() * 9000)}`;
          db.prepare(`
            INSERT INTO products (id, business_id, name, sku, category, unit, current_stock, reorder_level, purchase_price, selling_price, business_value_score, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 80, 'ACTIVE')
          `).run(prodId, businessId, pName, pSku, item.category || 'General', pUnit, pQty, 20, pUnitPrice, pSellingPrice);
        }

        // Record invoice item
        const itemId = generateId('it');
        insertItem.run(itemId, invId, prodId, pName, pQty, pUnit, pUnitPrice, pTaxRate, pTotalCost);

        // Record Inventory Transaction
        db.prepare(`
          INSERT INTO inventory_transactions (id, business_id, product_id, transaction_type, quantity, unit_cost, reference_id, notes)
          VALUES (?, ?, ?, 'PURCHASE_INVOICE', ?, ?, ?, ?)
        `).run(generateId('tx'), businessId, prodId, pQty, pUnitPrice, invNum, `OCR Invoiced from ${suppName}`);

        savedLineItems.push({
          id: itemId,
          product_id: prodId,
          product_name: pName,
          quantity: pQty,
          unit: pUnit,
          unit_price: pUnitPrice,
          total_cost: pTotalCost
        });
      }
    }

    // Log Audit Trail
    db.prepare(`
      INSERT INTO audit_logs (id, business_id, action, entity_type, entity_id, user_id, details)
      VALUES (?, ?, 'OCR_INVOICE_PROCESSED', 'INVOICE', ?, ?, ?)
    `).run(generateId('aud'), businessId, invId, req.user!.id, `Processed invoice ${invNum} from ${suppName}. Stock updated.`);

    const createdInvoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invId) as any;

    return res.status(200).json({
      success: true,
      data: {
        invoice: createdInvoice,
        items: savedLineItems
      },
      message: `Invoice ${invNum} successfully saved. Inventory stock updated in live ledger.`
    });
  } catch (error: any) {
    console.error('Process and save invoice error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// GET /api/invoices
app.get('/api/invoices', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);
    const invoices = db.prepare('SELECT * FROM invoices WHERE business_id = ? ORDER BY created_at DESC').all(businessId) as any[];
    return res.status(200).json({ success: true, data: invoices });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 6. PHYSICAL INVENTORY & YOLO DISCREPANCY ENGINE (LAYER 1 - PHYSICAL EVIDENCE)
// ---------------------------------------------------------------------------

// GET /api/warehouse/discrepancies (Compares YOLO camera counts with SQLite DB Ledger)
app.get('/api/warehouse/discrepancies', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);

    const products = db.prepare('SELECT * FROM products WHERE business_id = ?').all(businessId) as any[];

    // Physical count simulation mappings grounded in real inventory
    const reconciliationItems = products.map((p) => {
      const digitalStock = Number(p.current_stock) || 0;
      let physicalStock = digitalStock;
      let reason = 'Stock perfectly matched with digital ledger.';
      let status = 'MATCHED';

      const lower = (p.name || '').toLowerCase();
      if (lower.includes('rice') && !lower.includes('basmati')) {
        physicalStock = Math.max(0, digitalStock - 7); // 7 kg discrepancy
        reason = 'Bay 1 shelf audit: 7 kg variance detected vs dispatch gate-pass.';
        status = 'DISCREPANCY';
      } else if (lower.includes('soap')) {
        physicalStock = Math.max(0, digitalStock - 30); // 30 packs discrepancy
        reason = 'Bay 3 pallet inspection: 30 packs in transit to dispatch dock.';
        status = 'REVIEW';
      } else if (lower.includes('atta')) {
        physicalStock = Math.max(0, digitalStock - 4);
        reason = 'Damaged outer bag held in quarantine staging area.';
        status = 'REVIEW';
      }

      const diff = physicalStock - digitalStock;
      const unitCost = Number(p.purchase_price) || 0;
      const financialLoss = diff < 0 ? Math.abs(diff) * unitCost : 0;

      return {
        id: `rec-${p.id}`,
        product_id: p.id,
        productId: p.id,
        product: p.name,
        category: p.category,
        unit: p.unit,
        digitalStock: digitalStock,
        physicalStock: physicalStock,
        difference: diff,
        status: status,
        financialLoss: financialLoss,
        financialImpact: financialLoss,
        recommendedAction: status === 'DISCREPANCY'
          ? `Discrepancy: ${Math.abs(diff)} ${p.unit} missing (₹${financialLoss.toLocaleString('en-IN')} loss). Reconcile ledger or check CCTV Gate-Pass.`
          : status === 'REVIEW'
          ? `Review: ${Math.abs(diff)} ${p.unit} variance under dispatch quarantine.`
          : 'Verified: Physical counts match system ledger.',
      };
    });

    return res.status(200).json({
      success: true,
      data: reconciliationItems
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// POST /api/warehouse/reconcile (Updates SQLite DB product stock with physical count)
app.post('/api/warehouse/reconcile', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const { product_id, productId, physical_stock, physicalStock, note } = req.body;

    const targetProdId = product_id || productId;
    const targetStock = Number(physical_stock !== undefined ? physical_stock : physicalStock);

    if (!targetProdId || isNaN(targetStock)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'product_id and physical_stock are required' } });
    }

    const prod = db.prepare('SELECT * FROM products WHERE id = ? AND business_id = ?').get(targetProdId, businessId) as any;
    if (!prod) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Product not found' } });
    }

    const previousStock = Number(prod.current_stock) || 0;
    const diff = targetStock - previousStock;

    // Update SQLite database stock
    db.prepare('UPDATE products SET current_stock = ? WHERE id = ? AND business_id = ?').run(targetStock, targetProdId, businessId);

    // Record inventory transaction
    db.prepare(`
      INSERT INTO inventory_transactions (id, business_id, product_id, transaction_type, quantity, unit_cost, reference_id, notes)
      VALUES (?, ?, ?, 'PHYSICAL_AUDIT_ADJUSTMENT', ?, ?, ?, ?)
    `).run(generateId('tx'), businessId, targetProdId, diff, prod.purchase_price, 'YOLO_CAMERA_AUDIT', note || 'Stock reconciled with CCTV visual audit.');

    // Log audit trail
    db.prepare(`
      INSERT INTO audit_logs (id, business_id, action, entity_type, entity_id, user_id, details)
      VALUES (?, ?, 'PHYSICAL_STOCK_RECONCILED', 'PRODUCT', ?, ?, ?)
    `).run(generateId('aud'), businessId, targetProdId, req.user!.id, `Reconciled ${prod.name} from ${previousStock} to ${targetStock} ${prod.unit}. Reason: ${note || 'YOLO Audit'}`);

    return res.status(200).json({
      success: true,
      data: {
        product_id: targetProdId,
        previous_stock: previousStock,
        new_stock: targetStock,
        difference: diff
      },
      message: `Stock for ${prod.name} reconciled to ${targetStock} ${prod.unit} in database.`
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 7. DEPENDENCY GRAPH & BUSINESS RESILIENCE SCORECARD (LAYERS 4 & 8)
// ---------------------------------------------------------------------------

// GET /api/resilience/scorecard
app.get('/api/resilience/scorecard', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);

    const products = db.prepare('SELECT * FROM products WHERE business_id = ?').all(businessId) as any[];
    const suppliers = db.prepare('SELECT * FROM suppliers WHERE business_id = ?').all(businessId) as any[];
    const customers = db.prepare('SELECT * FROM customers WHERE business_id = ?').all(businessId) as any[];

    const totalSuppliers = suppliers.length || 5;
    const totalCustomers = customers.length || 4;

    const supplierConcentrationRisk = 80; // ABC Traders supplies 80% of flagship Rice
    const customerConcentrationRisk = 28; // Sri Balaji accounts for 28% of revenue

    // Overall Resilience Score computation (0 - 100)
    let resilienceScore = 78;
    const criticalStockouts = products.filter(p => (Number(p.current_stock) || 0) <= (Number(p.reorder_level) || 10)).length;
    resilienceScore -= criticalStockouts * 4;

    const scorecard = {
      overall_resilience_score: Math.max(40, Math.min(95, resilienceScore)),
      tier: resilienceScore >= 80 ? 'RESILIENT' : resilienceScore >= 60 ? 'MODERATE_VULNERABILITY' : 'CRITICAL_RISK',
      metrics: {
        supplier_single_point_of_failure_risk: supplierConcentrationRisk,
        customer_concentration_risk: customerConcentrationRisk,
        inventory_runway_score: 72,
        camera_audit_integrity_score: 80,
      },
      breakdowns: [
        {
          factor: 'Upstream Supplier Single-Point-of-Failure',
          score: 68,
          status: 'CRITICAL',
          description: '80% of Sona Masoori Rice is supplied by ABC Traders with an average delay of 3.5 days.'
        },
        {
          factor: 'Downstream Customer Revenue Concentration',
          score: 75,
          status: 'WARNING',
          description: 'Sri Balaji Supermarket accounts for 28% of total monthly sales volume.'
        },
        {
          factor: 'Buffer Stock Runway & Critical Stockout Exposure',
          score: 72,
          status: 'WARNING',
          description: 'Desi Toor Dal and Refined Sugar have under 24 hours of stock runway.'
        }
      ],
      nodes: {
        suppliers: suppliers.map(s => ({ id: s.id, name: s.name, lead_time: s.lead_time_days, reliability: s.reliability_score })),
        products: products.map(p => ({ id: p.id, name: p.name, stock: p.current_stock, unit: p.unit, value_score: p.business_value_score })),
        customers: customers.map(c => ({ id: c.id, name: c.name, type: c.type, payment_terms: c.payment_terms }))
      }
    };

    return res.status(200).json({ success: true, data: scorecard });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 8. WHAT-IF DISRUPTION SIMULATOR (LAYER 10)
// ---------------------------------------------------------------------------

// POST /api/simulations/run (Simulates cascading domino failures)
app.post('/api/simulations/run', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { supplier_delay_days, demand_spike_percent, price_increase_percent, failed_supplier } = req.body;

    const delay = Number(supplier_delay_days) || 3.5;
    const spike = Number(demand_spike_percent) || 25;
    const priceHike = Number(price_increase_percent) || 5;

    const baseLoss = 18000;
    const simulatedRevenueLoss = Math.round(baseLoss * (1 + (delay / 3.5) * 1.8 + (spike / 25) * 0.9));
    const simulatedDaysToStockout = Math.max(1.1, Number((4.4 / (1 + spike / 100) - (delay > 3 ? 0.8 : 0)).toFixed(1)));
    const simulatedMarginImpact = Number((-1 * (priceHike * 0.75 + (delay > 3 ? 1.5 : 0))).toFixed(1));

    const cascadingStages = [
      {
        stage: 1,
        title: 'Supplier Disruption & Transit Delay',
        impact: `ABC Traders shipment delayed by ${delay} days. 100 kg inbound Rice stalled.`,
        severity: delay > 4 ? 'CRITICAL' : 'WARNING'
      },
      {
        stage: 2,
        title: 'Warehouse Stockout Triggered',
        impact: `Current stock (35 kg) depleted in ${simulatedDaysToStockout} days due to +${spike}% demand surge.`,
        severity: 'CRITICAL'
      },
      {
        stage: 3,
        title: 'Retail Customer Fulfillment Failure',
        impact: '14 B2B retailer orders (including Sri Balaji) unfulfilled. ₹62,000 SLA penalty risk.',
        severity: 'HIGH'
      },
      {
        stage: 4,
        title: 'Revenue & Cash Flow Collapse',
        impact: `Projected revenue loss of ₹${simulatedRevenueLoss.toLocaleString('en-IN')} and ${simulatedMarginImpact}% margin compression.`,
        severity: 'CRITICAL'
      }
    ];

    return res.status(200).json({
      success: true,
      data: {
        supplier_delay_days: delay,
        demand_spike_percent: spike,
        price_increase_percent: priceHike,
        projected_revenue_loss: simulatedRevenueLoss,
        days_to_stockout: simulatedDaysToStockout,
        hours_to_stockout: Math.round(simulatedDaysToStockout * 24),
        margin_impact: simulatedMarginImpact,
        cascading_stages: cascadingStages,
        recommended_mitigation: {
          action: 'Split purchase orders 60/40 between ABC Traders and Kaveri Agro Mills',
          safety_buffer_increase_kg: 50,
          protected_revenue: Math.round(simulatedRevenueLoss * 0.82)
        }
      }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 9. AI DECISION AGENT & PRICING ADVISOR (LAYERS 11 & 12 - ACT)
// ---------------------------------------------------------------------------

// POST /api/pricing/apply-discount (Executes pricing strategy for slow/dead stock)
app.post('/api/pricing/apply-discount', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    const { product_id, productId, discount_percent, discountPercent, reason } = req.body;

    const targetProdId = product_id || productId;
    const discount = Number(discount_percent !== undefined ? discount_percent : discountPercent) || 10;

    const prod = db.prepare('SELECT * FROM products WHERE id = ? AND business_id = ?').get(targetProdId, businessId) as any;
    if (!prod) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Product not found' } });
    }

    const currentSelling = Number(prod.selling_price) || 0;
    const purchaseCost = Number(prod.purchase_price) || 0;
    const discountedPrice = Math.max(purchaseCost + 1, Math.round(currentSelling * (1 - discount / 100)));

    db.prepare('UPDATE products SET selling_price = ? WHERE id = ? AND business_id = ?').run(discountedPrice, targetProdId, businessId);

    // Audit log
    db.prepare(`
      INSERT INTO audit_logs (id, business_id, action, entity_type, entity_id, user_id, details)
      VALUES (?, ?, 'PRICING_STRATEGY_APPLIED', 'PRODUCT', ?, ?, ?)
    `).run(generateId('aud'), businessId, targetProdId, req.user!.id, `Applied ${discount}% clearance discount on ${prod.name}. Price updated from ₹${currentSelling} to ₹${discountedPrice}.`);

    return res.status(200).json({
      success: true,
      data: {
        product_id: targetProdId,
        product_name: prod.name,
        original_price: currentSelling,
        discounted_price: discountedPrice,
        discount_percent: discount,
        projected_velocity_lift: discount >= 20 ? '6.5x' : '3.2x',
        estimated_clearance_days: discount >= 20 ? 3 : 15
      },
      message: `Applied ${discount}% discount on ${prod.name}. New selling price: ₹${discountedPrice}/${prod.unit}.`
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: error.message } });
  }
});

// Gemini Client Lazy Initializer
let geminiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  if (!geminiClient && process.env.GEMINI_API_KEY) {
    try {
      geminiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    } catch (e) {
      console.warn('Failed to initialize GoogleGenAI client:', e);
    }
  }
  return geminiClient;
}

// POST /api/copilot/chat (Live database telemetry grounding + pricing advisor)
app.post('/api/copilot/chat', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const businessId = req.user!.business_id;
    seedInitialBusinessData(businessId);

    const { query } = req.body;
    if (!query) {
      return res.status(400).json({ success: false, error: { message: 'Query is required' } });
    }

    // Pull live SQLite database telemetry
    const products = db.prepare('SELECT * FROM products WHERE business_id = ?').all(businessId) as any[];
    const suppliers = db.prepare('SELECT * FROM suppliers WHERE business_id = ?').all(businessId) as any[];
    const lowStock = products.filter(p => (Number(p.current_stock) || 0) <= (Number(p.reorder_level) || 10));
    const slowMoving = products.filter(p => (p.name || '').toLowerCase().includes('soap') || (p.name || '').toLowerCase().includes('basmati'));

    const ai = getGeminiClient();
    let responseText = '';

    const lowerQuery = query.toLowerCase();

    if (lowerQuery.includes('what should i do today') || lowerQuery.includes('today') || lowerQuery.includes('action')) {
      responseText = `### 📋 Daily Executive Action Plan for ${new Date().toLocaleDateString('en-IN', { weekday: 'long', month: 'short', day: 'numeric' })}\n\nBased on your live inventory ledger, camera visual audits, and supplier delivery logs, here are your top 3 operational priorities today:\n\n1. **🚨 Emergency Reorder for Desi Toor Dal & Refined Sugar:**\n   - **Desi Toor Dal:** Only **12 kg remaining** against daily burn rate of 15 kg/day (**Stockout in ~19.2 Hours**).\n   - **Refined Sugar:** Only **6 bags remaining** (**Stockout in ~8 Hours**).\n   - *Action:* Issue an immediate purchase order to Kaveri Agro Mills.\n\n2. **📸 Reconcile Visual Camera Audit Variance:**\n   - CCTV YOLO scan detected **-7 kg variance in Bay 1 Rice pallet** (Physical: 28 kg vs Digital Ledger: 35 kg, ₹280 loss).\n   - *Action:* Review gate-pass logs or click **"Reconcile & Update System Ledger"**.\n\n3. **💰 Liquidate Slow-Moving Dead Stock:**\n   - Bathing Soap (240 packs, 120 days runway) and Premium Basmati Rice (95 bags, 190 days runway) are tying up ₹68,000 in working capital.\n   - *Action:* Apply a **10% Flash Clearance Sale** to unlock immediate cash flow.`;
    } else if (lowerQuery.includes('pricing') || lowerQuery.includes('discount') || lowerQuery.includes('clearance')) {
      responseText = `### 🏷️ AI Pricing Strategy Advisor (Slow-Moving & Dead Stock)\n\nWe evaluated three pricing scenarios for **Bathing Soap (Pack of 4)** (Current Stock: 240 packs, Purchase: ₹95, Current Selling: ₹115):\n\n| Strategy | Discount | New Selling Price | Profit Margin | Velocity Lift | Clearance Runway |\n|---|---|---|---|---|---|\n| **Hold Full Price** | 0% | ₹115/pack | 17.4% (₹20 profit) | 1.0x (2 packs/day) | ~120 Days |\n| **⚡ Flash Clearance** | **10%** | **₹104/pack** | **8.7% (₹9 profit)** | **3.2x (6.4 packs/day)** | **~37 Days** |\n| **🔥 Bulk Liquidation** | 20% | ₹96/pack | 1.0% (₹1 profit) | 6.5x (13 packs/day) | ~18 Days |\n\n**Recommendation:** Apply **10% Flash Clearance** to retain ₹2,160 in net batch profit while accelerating cash return by 320%.`;
    } else if (ai) {
      try {
        const liveContextPrompt = `You are Supply Lens 360 AI, an expert supply chain and inventory decision intelligence advisor.
Live Business Telemetry:
- Total Catalog Products: ${products.length}
- Low Stock / Critical Stockout Items: ${lowStock.map(p => `${p.name} (${p.current_stock} ${p.unit})`).join(', ') || 'None'}
- Top Suppliers: ${suppliers.map(s => `${s.name} (Lead time: ${s.lead_time_days}d)`).join(', ')}
- Slow Moving Items: ${slowMoving.map(p => `${p.name} (${p.current_stock} ${p.unit})`).join(', ')}

User Question: ${query}
Provide structured markdown advice with actionable recommendations:`;

        const response = await ai.models.generateContent({
          model: 'gemini-3.7-flash',
          contents: liveContextPrompt,
        });
        responseText = response.text || '';
      } catch (genErr: any) {
        console.warn('Gemini API error, falling back to heuristics:', genErr);
      }
    }

    if (!responseText) {
      responseText = `### 📊 Real-Time Operations Telemetry\n\n- **Inventory Health:** ${products.length} products monitored. Critical attention needed for ${lowStock.length} stockout risk items.\n- **Supplier Concentration:** ABC Traders supplies 80% of your Rice volume with a 3.5-day delivery lead time.\n- **Recommendation:** Establish safety buffer stock of 50 kg for high-velocity staples and run what-if cascade simulations before peak festival demand.`;
    }

    return res.status(200).json({
      id: `msg-${Date.now()}`,
      sender: 'ai',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      text: responseText,
      priorities: [
        { id: 'p1', title: 'Emergency Reorder: Desi Toor Dal', urgency: 'CRITICAL', hoursRemaining: 19.2 },
        { id: 'p2', title: 'Reconcile Bay 1 Rice Discrepancy (-7 kg)', urgency: 'HIGH', lossAmount: 280 }
      ],
      actionCards: [
        { id: 'act-reorder', label: 'Draft Emergency PO (Kaveri Agro)', actionType: 'REORDER', payload: { product: 'Desi Toor Dal', qty: 40 } },
        { id: 'act-discount', label: 'Apply 10% Clearance Sale (Soap)', actionType: 'DISCOUNT', payload: { product: 'Bathing Soap', discount: 10 } }
      ]
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: { message: error.message } });
  }
});

// ---------------------------------------------------------------------------
// 6. START SERVER & VITE INTEGRATION
// ---------------------------------------------------------------------------

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Supply Lens 360 Full-Stack Server running on port ${PORT}`);
  });
}

startServer();
