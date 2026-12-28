import os
import hmac
import math
import time
import hashlib
import calendar
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from werkzeug.security import generate_password_hash, check_password_hash

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_NAME = os.path.join(BASE_DIR, "expenses.db")
CAIRO_TZ = timezone(timedelta(hours=2))
PIN_SALT = "smart-finance-pin-salt-v1"

MAX_PIN_ATTEMPTS = 5
PIN_LOCKOUT_SECONDS = 900  # 15 minutes

MONTH_SHORT = [
    "", "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
]
MONTH_FULL = [
    "", "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
]
WEEKDAY_NAMES = [
    "Monday", "Tuesday", "Wednesday", "Thursday",
    "Friday", "Saturday", "Sunday"
]


class OverdraftError(ValueError):
    """Raised when an expense or transfer would put a wallet below zero without explicit confirmation."""

    def __init__(self, wallet_name, current_balance, required_amount, projected_balance):
        self.wallet_name = wallet_name
        self.current_balance = round(float(current_balance), 2)
        self.required_amount = round(float(required_amount), 2)
        self.projected_balance = round(float(projected_balance), 2)
        msg = (
            f"Overdraft warning on {wallet_name}: available {self.current_balance:,.2f}, "
            f"required {self.required_amount:,.2f} (new balance: {self.projected_balance:,.2f})."
        )
        super().__init__(msg)

    def to_dict(self):
        return {
            "error": str(self),
            "code": "overdraft_warning",
            "wallet_name": self.wallet_name,
            "current_balance": self.current_balance,
            "required_amount": self.required_amount,
            "projected_balance": self.projected_balance,
        }


def cairo_now():
    return datetime.now(CAIRO_TZ)


def shift_month(year, month, delta):
    total = year * 12 + (month - 1) + delta
    return total // 12, (total % 12) + 1


def parse_month_str(month_str=None):
    if month_str and len(month_str) == 7 and month_str[4] == "-":
        try:
            y, m = int(month_str[:4]), int(month_str[5:7])
            if 1 <= m <= 12:
                return y, m, f"{y:04d}-{m:02d}"
        except ValueError:
            pass
    now = cairo_now()
    return now.year, now.month, now.strftime("%Y-%m")


def parse_date_str(date_str=None):
    if date_str and len(str(date_str)) >= 10:
        clean = str(date_str)[:10]
        try:
            dt = datetime.strptime(clean, "%Y-%m-%d").date()
            return dt, dt.strftime("%Y-%m-%d")
        except ValueError:
            pass
    today = cairo_now().date()
    return today, today.strftime("%Y-%m-%d")


def _legacy_hash_pin(pin):
    raw = f"{PIN_SALT}:{str(pin).strip()}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _hash_pin(pin):
    return generate_password_hash(str(pin).strip())


def _is_modern_pin_hash(stored_hash):
    h = str(stored_hash or "")
    return h.startswith("scrypt:") or h.startswith("pbkdf2:")


def get_connection():
    conn = sqlite3.connect(DB_NAME, timeout=20)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 20000")
    return conn


@contextmanager
def db_conn():
    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _ensure_column(cur, table, column, definition):
    cols = [row["name"] for row in cur.execute(f"PRAGMA table_info({table})").fetchall()]
    if column not in cols:
        cur.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
        return True
    return False


def _normalize_direction(direction):
    d = str(direction or "debit").lower().strip()
    if d in ("credit", "owed", "owed_to_me"):
        return "credit"
    return "debit"


def _get_default_wallet_id(conn):
    row = conn.execute(
        "SELECT id FROM wallets ORDER BY is_default DESC, id ASC LIMIT 1"
    ).fetchone()
    return int(row["id"]) if row else None


def _get_period_key(frequency, dt):
    freq = (frequency or "monthly").lower()
    if freq == "weekly":
        iso = dt.isocalendar()
        return f"{iso[0]}-W{iso[1]:02d}"
    if freq == "yearly":
        return f"{dt.year:04d}"
    return f"{dt.year:04d}-{dt.month:02d}"


def _get_wallet_info_with_balance(conn, wallet_id):
    w = conn.execute("SELECT id, name, initial_balance FROM wallets WHERE id = ?", (wallet_id,)).fetchone()
    if not w:
        return None
    tx_row = conn.execute("""
        SELECT
            COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS total_income,
            COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS total_expense
        FROM transactions
        WHERE wallet_id = ?
    """, (wallet_id,)).fetchone()
    tr_in = float(conn.execute(
        "SELECT COALESCE(SUM(amount), 0) FROM wallet_transfers WHERE to_wallet_id = ?",
        (wallet_id,)
    ).fetchone()[0] or 0.0)
    tr_out = float(conn.execute(
        "SELECT COALESCE(SUM(amount + COALESCE(fee, 0)), 0) FROM wallet_transfers WHERE from_wallet_id = ?",
        (wallet_id,)
    ).fetchone()[0] or 0.0)

    bal = round(
        float(w["initial_balance"] or 0.0)
        + float(tx_row["total_income"] or 0.0)
        - float(tx_row["total_expense"] or 0.0)
        + tr_in
        - tr_out,
        2,
    )
    return {"id": int(w["id"]), "name": w["name"], "balance": bal}


def _check_wallet_overdraft(conn, wallet_id, outgoing_amount, allow_overdraft=False, balance_adjustment=0.0):
    if allow_overdraft or wallet_id is None:
        return
    req = round(float(outgoing_amount or 0.0), 2)
    if req <= 0:
        return
    info = _get_wallet_info_with_balance(conn, wallet_id)
    if not info:
        return
    effective_bal = round(info["balance"] + float(balance_adjustment or 0.0), 2)
    projected = round(effective_bal - req, 2)
    if projected < 0:
        raise OverdraftError(info["name"], effective_bal, req, projected)


def create_sanitized_backup(dest_path):
    """Create a consistent SQLite backup file with sensitive auth hashes stripped."""
    src = get_connection()
    dst = sqlite3.connect(dest_path)
    try:
        src.backup(dst)
        dst.execute(
            "DELETE FROM settings WHERE key IN ('app_pin_hash', 'pin_failed_attempts', 'pin_locked_until')"
        )
        dst.commit()
    finally:
        dst.close()
        src.close()


def init_db():
    default_pin = str(os.environ.get("APP_PIN", "1234")).strip() or "1234"

    with db_conn() as conn:
        cur = conn.cursor()

        cur.execute("""
            CREATE TABLE IF NOT EXISTS categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                icon TEXT NOT NULL DEFAULT '📌',
                color TEXT NOT NULL DEFAULT '#10B981',
                type TEXT NOT NULL DEFAULT 'expense',
                monthly_budget REAL NOT NULL DEFAULT 0
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS wallets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                icon TEXT NOT NULL DEFAULT '💵',
                color TEXT NOT NULL DEFAULT '#10B981',
                initial_balance REAL NOT NULL DEFAULT 0,
                is_default INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS wallet_transfers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_wallet_id INTEGER NOT NULL,
                to_wallet_id INTEGER NOT NULL,
                amount REAL NOT NULL,
                fee REAL NOT NULL DEFAULT 0,
                note TEXT DEFAULT '',
                date TEXT NOT NULL,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (from_wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
                FOREIGN KEY (to_wallet_id) REFERENCES wallets(id) ON DELETE CASCADE
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                amount REAL NOT NULL,
                type TEXT NOT NULL DEFAULT 'expense',
                category_id INTEGER,
                wallet_id INTEGER,
                date TEXT NOT NULL,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
                FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE SET NULL
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS debts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                amount REAL NOT NULL,
                paid_amount REAL NOT NULL DEFAULT 0,
                direction TEXT NOT NULL DEFAULT 'debit',
                due_date TEXT,
                note TEXT DEFAULT '',
                is_paid INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS debt_payments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                debt_id INTEGER NOT NULL,
                amount REAL NOT NULL,
                wallet_id INTEGER,
                note TEXT DEFAULT '',
                date TEXT NOT NULL,
                linked_tx_id INTEGER,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (debt_id) REFERENCES debts(id) ON DELETE CASCADE,
                FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE SET NULL
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS recurring_bills (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                amount REAL NOT NULL,
                category_id INTEGER,
                wallet_id INTEGER,
                frequency TEXT NOT NULL DEFAULT 'monthly',
                due_day INTEGER NOT NULL DEFAULT 1,
                due_month INTEGER,
                icon TEXT NOT NULL DEFAULT '📅',
                color TEXT NOT NULL DEFAULT '#6366F1',
                is_active INTEGER NOT NULL DEFAULT 1,
                last_paid_date TEXT,
                last_paid_period TEXT,
                last_paid_tx_id INTEGER,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
                FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE SET NULL
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS quick_templates (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                amount REAL NOT NULL,
                type TEXT NOT NULL DEFAULT 'expense',
                category_id INTEGER,
                wallet_id INTEGER,
                icon TEXT NOT NULL DEFAULT '⚡',
                sort_order INTEGER NOT NULL DEFAULT 0,
                usage_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
                FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE SET NULL
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS savings_goals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                target_amount REAL NOT NULL,
                current_amount REAL NOT NULL DEFAULT 0,
                deadline TEXT,
                icon TEXT NOT NULL DEFAULT '🎯',
                color TEXT NOT NULL DEFAULT '#10B981',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS goal_contributions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                goal_id INTEGER NOT NULL,
                amount REAL NOT NULL,
                note TEXT DEFAULT '',
                date TEXT NOT NULL,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (goal_id) REFERENCES savings_goals(id) ON DELETE CASCADE
            )
        """)

        # Safe non-destructive migrations for existing databases
        _ensure_column(cur, "categories", "icon", "TEXT NOT NULL DEFAULT '📌'")
        _ensure_column(cur, "categories", "color", "TEXT NOT NULL DEFAULT '#10B981'")
        _ensure_column(cur, "categories", "type", "TEXT NOT NULL DEFAULT 'expense'")
        _ensure_column(cur, "categories", "monthly_budget", "REAL NOT NULL DEFAULT 0")
        cur.execute("UPDATE categories SET type = LOWER(COALESCE(NULLIF(TRIM(type), ''), 'expense'))")

        _ensure_column(cur, "wallets", "icon", "TEXT NOT NULL DEFAULT '💵'")
        _ensure_column(cur, "wallets", "color", "TEXT NOT NULL DEFAULT '#10B981'")
        _ensure_column(cur, "wallets", "initial_balance", "REAL NOT NULL DEFAULT 0")
        _ensure_column(cur, "wallets", "is_default", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cur, "wallets", "created_at", "TEXT")

        _ensure_column(cur, "wallet_transfers", "fee", "REAL NOT NULL DEFAULT 0")
        _ensure_column(cur, "wallet_transfers", "note", "TEXT DEFAULT ''")
        _ensure_column(cur, "wallet_transfers", "date", "TEXT")
        _ensure_column(cur, "wallet_transfers", "created_at", "TEXT")

        _ensure_column(cur, "transactions", "type", "TEXT NOT NULL DEFAULT 'expense'")
        _ensure_column(cur, "transactions", "category_id", "INTEGER")
        _ensure_column(cur, "transactions", "wallet_id", "INTEGER")
        _ensure_column(cur, "transactions", "date", "TEXT")
        _ensure_column(cur, "transactions", "created_at", "TEXT")

        _ensure_column(cur, "debts", "direction", "TEXT NOT NULL DEFAULT 'debit'")
        _ensure_column(cur, "debts", "due_date", "TEXT")
        added_is_paid = _ensure_column(cur, "debts", "is_paid", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cur, "debts", "paid_amount", "REAL NOT NULL DEFAULT 0")
        _ensure_column(cur, "debts", "note", "TEXT DEFAULT ''")
        _ensure_column(cur, "debts", "created_at", "TEXT")

        _ensure_column(cur, "debt_payments", "wallet_id", "INTEGER")
        _ensure_column(cur, "debt_payments", "note", "TEXT DEFAULT ''")
        added_dp_date = _ensure_column(cur, "debt_payments", "date", "TEXT")
        _ensure_column(cur, "debt_payments", "linked_tx_id", "INTEGER")
        _ensure_column(cur, "debt_payments", "created_at", "TEXT")
        if added_dp_date:
            dp_cols = [r["name"] for r in cur.execute("PRAGMA table_info(debt_payments)").fetchall()]
            if "payment_date" in dp_cols:
                cur.execute("UPDATE debt_payments SET date = COALESCE(payment_date, date('now')) WHERE date IS NULL")
            else:
                cur.execute("UPDATE debt_payments SET date = COALESCE(SUBSTR(created_at, 1, 10), date('now')) WHERE date IS NULL")

        _ensure_column(cur, "recurring_bills", "category_id", "INTEGER")
        _ensure_column(cur, "recurring_bills", "wallet_id", "INTEGER")
        _ensure_column(cur, "recurring_bills", "frequency", "TEXT NOT NULL DEFAULT 'monthly'")
        _ensure_column(cur, "recurring_bills", "due_day", "INTEGER NOT NULL DEFAULT 1")
        _ensure_column(cur, "recurring_bills", "due_month", "INTEGER")
        _ensure_column(cur, "recurring_bills", "icon", "TEXT NOT NULL DEFAULT '📅'")
        _ensure_column(cur, "recurring_bills", "color", "TEXT NOT NULL DEFAULT '#6366F1'")
        _ensure_column(cur, "recurring_bills", "is_active", "INTEGER NOT NULL DEFAULT 1")
        _ensure_column(cur, "recurring_bills", "last_paid_date", "TEXT")
        _ensure_column(cur, "recurring_bills", "last_paid_period", "TEXT")
        _ensure_column(cur, "recurring_bills", "last_paid_tx_id", "INTEGER")
        _ensure_column(cur, "recurring_bills", "created_at", "TEXT")

        _ensure_column(cur, "quick_templates", "type", "TEXT NOT NULL DEFAULT 'expense'")
        _ensure_column(cur, "quick_templates", "category_id", "INTEGER")
        _ensure_column(cur, "quick_templates", "wallet_id", "INTEGER")
        _ensure_column(cur, "quick_templates", "icon", "TEXT NOT NULL DEFAULT '⚡'")
        _ensure_column(cur, "quick_templates", "sort_order", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cur, "quick_templates", "usage_count", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cur, "quick_templates", "created_at", "TEXT")

        _ensure_column(cur, "savings_goals", "current_amount", "REAL NOT NULL DEFAULT 0")
        _ensure_column(cur, "savings_goals", "deadline", "TEXT")
        _ensure_column(cur, "savings_goals", "icon", "TEXT NOT NULL DEFAULT '🎯'")
        _ensure_column(cur, "savings_goals", "color", "TEXT NOT NULL DEFAULT '#10B981'")
        _ensure_column(cur, "savings_goals", "created_at", "TEXT")

        _ensure_column(cur, "goal_contributions", "note", "TEXT DEFAULT ''")
        _ensure_column(cur, "goal_contributions", "date", "TEXT")
        _ensure_column(cur, "goal_contributions", "created_at", "TEXT")

        if added_is_paid:
            debt_cols = [r["name"] for r in cur.execute("PRAGMA table_info(debts)").fetchall()]
            if "status" in debt_cols:
                cur.execute("UPDATE debts SET is_paid = 1 WHERE LOWER(status) IN ('paid', 'settled', 'done')")

        # Migrate legacy debts table if it had CHECK constraint on direction
        debts_sql_row = cur.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='debts'"
        ).fetchone()
        if debts_sql_row and debts_sql_row["sql"] and "CHECK" in debts_sql_row["sql"].upper():
            cur.execute("""
                CREATE TABLE IF NOT EXISTS debts_migrated (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    amount REAL NOT NULL,
                    paid_amount REAL NOT NULL DEFAULT 0,
                    direction TEXT NOT NULL DEFAULT 'debit',
                    due_date TEXT,
                    note TEXT DEFAULT '',
                    is_paid INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT
                )
            """)
            cur.execute("""
                INSERT INTO debts_migrated (id, title, amount, paid_amount, direction, due_date, note, is_paid, created_at)
                SELECT
                    id,
                    title,
                    amount,
                    CASE
                        WHEN COALESCE(paid_amount, 0) > 0 THEN paid_amount
                        WHEN COALESCE(is_paid, 0) = 1 THEN amount
                        ELSE 0
                    END,
                    CASE
                        WHEN LOWER(direction) IN ('credit', 'owed', 'owed_to_me') THEN 'credit'
                        ELSE 'debit'
                    END,
                    due_date,
                    COALESCE(note, ''),
                    COALESCE(is_paid, 0),
                    created_at
                FROM debts
            """)
            cur.execute("DROP TABLE debts")
            cur.execute("ALTER TABLE debts_migrated RENAME TO debts")
        else:
            cur.execute("""
                UPDATE debts
                SET direction = CASE
                    WHEN LOWER(direction) IN ('credit', 'owed', 'owed_to_me') THEN 'credit'
                    ELSE 'debit'
                END
                WHERE LOWER(COALESCE(direction, '')) NOT IN ('credit', 'debit')
            """)

        cur.execute("UPDATE debts SET paid_amount = amount WHERE is_paid = 1 AND COALESCE(paid_amount, 0) = 0")

        # Performance indexes
        cur.execute("CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_tx_type_date ON transactions(type, date)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_tx_cat ON transactions(category_id)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_tx_wallet ON transactions(wallet_id)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_transfer_date ON wallet_transfers(date)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_debt_pay_debt ON debt_payments(debt_id)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_goal_contrib_date ON goal_contributions(date)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_rec_last_tx ON recurring_bills(last_paid_tx_id)")

        # Default categories only if empty
        cat_count = cur.execute("SELECT COUNT(*) FROM categories").fetchone()[0]
        if cat_count == 0:
            defaults = [
                ("Food & Drinks", "🍔", "#F59E0B", "expense", 0),
                ("Transport", "🚗", "#3B82F6", "expense", 0),
                ("Shopping", "🛍️", "#EC4899", "expense", 0),
                ("Bills & Utilities", "⚡", "#EF4444", "expense", 0),
                ("Entertainment", "🎮", "#8B5CF6", "expense", 0),
                ("Health", "💊", "#14B8A6", "expense", 0),
                ("Savings", "🏦", "#10B981", "expense", 0),
                ("Other", "📌", "#64748B", "expense", 0),
                ("Salary", "💼", "#10B981", "income", 0),
                ("Freelance", "💻", "#06B6D4", "income", 0),
                ("Bonus / Gift", "🎁", "#A855F7", "income", 0),
            ]
            cur.executemany(
                "INSERT OR IGNORE INTO categories (name, icon, color, type, monthly_budget) VALUES (?, ?, ?, ?, ?)",
                defaults
            )

        # Default wallets only if empty
        wallet_count = cur.execute("SELECT COUNT(*) FROM wallets").fetchone()[0]
        if wallet_count == 0:
            cur.executemany(
                "INSERT OR IGNORE INTO wallets (name, icon, color, initial_balance, is_default) VALUES (?, ?, ?, ?, ?)",
                [
                    ("Cash", "💵", "#10B981", 0.0, 1),
                    ("Bank Account", "🏦", "#3B82F6", 0.0, 0),
                    ("InstaPay / Wallet", "📱", "#8B5CF6", 0.0, 0),
                ]
            )

        # Default settings & profile
        default_settings = [
            ("daily_limit_mode", "manual"),
            ("daily_limit_amount", "250"),
            ("monthly_budget", "6000"),
            ("daily_rollover", "0"),
            ("user_name", "Abdallah"),
            ("user_title", "Personal Money Hub"),
            ("user_avatar", "👤"),
            ("currency", "EGP"),
            ("lock_on_close", "1"),
            ("auto_lock_minutes", "5"),
            ("privacy_mode", "0"),
            ("app_pin_hash", _hash_pin(default_pin)),
            ("pin_length", str(len(default_pin))),
            ("pin_failed_attempts", "0"),
            ("pin_locked_until", "0"),
        ]
        cur.executemany(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            default_settings
        )

        # One-time migration: link historical transactions to default wallet
        migrated_row = cur.execute(
            "SELECT value FROM settings WHERE key = 'wallets_tx_migrated'"
        ).fetchone()
        if not migrated_row:
            def_wid = _get_default_wallet_id(conn)
            if def_wid is not None:
                cur.execute("UPDATE transactions SET wallet_id = ? WHERE wallet_id IS NULL", (def_wid,))
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('wallets_tx_migrated', '1')")

        # One-time starter Quick-Add Templates
        tpl_seeded = cur.execute(
            "SELECT value FROM settings WHERE key = 'quick_templates_seeded'"
        ).fetchone()
        if not tpl_seeded:
            tpl_count = cur.execute("SELECT COUNT(*) FROM quick_templates").fetchone()[0]
            if tpl_count == 0:
                def_wid = _get_default_wallet_id(conn)
                food_cat = cur.execute("SELECT id FROM categories WHERE LOWER(name) LIKE '%food%' AND type='expense' LIMIT 1").fetchone()
                trans_cat = cur.execute("SELECT id FROM categories WHERE LOWER(name) LIKE '%transport%' AND type='expense' LIMIT 1").fetchone()
                sal_cat = cur.execute("SELECT id FROM categories WHERE LOWER(name) LIKE '%salary%' AND type='income' LIMIT 1").fetchone()
                bank_w = cur.execute("SELECT id FROM wallets WHERE LOWER(name) LIKE '%bank%' LIMIT 1").fetchone()

                starters = [
                    ("Coffee", 50, "expense", food_cat["id"] if food_cat else None, def_wid, "☕", 1),
                    ("Transport", 35, "expense", trans_cat["id"] if trans_cat else None, def_wid, "🚗", 2),
                    ("Lunch", 120, "expense", food_cat["id"] if food_cat else None, def_wid, "🍔", 3),
                    ("Salary", 10000, "income", sal_cat["id"] if sal_cat else None, bank_w["id"] if bank_w else def_wid, "💼", 4),
                ]
                cur.executemany(
                    "INSERT INTO quick_templates (title, amount, type, category_id, wallet_id, icon, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    starters
                )
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('quick_templates_seeded', '1')")


# -------------------- PROFILE, AUTH & SETTINGS --------------------

def _read_raw_settings(conn):
    rows = conn.execute("SELECT key, value FROM settings").fetchall()
    return {r["key"]: r["value"] for r in rows}


def _set_setting(conn, key, value):
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value))
    )


def _read_settings(conn):
    raw = _read_raw_settings(conn)
    return {
        "daily_limit_mode": raw.get("daily_limit_mode", "manual"),
        "daily_limit_amount": float(raw.get("daily_limit_amount", 250) or 250),
        "monthly_budget": float(raw.get("monthly_budget", 6000) or 6000),
        "daily_rollover": raw.get("daily_rollover", "0") == "1",
    }


def _read_profile(conn):
    raw = _read_raw_settings(conn)
    try:
        auto_lock = int(raw.get("auto_lock_minutes", 5) or 0)
    except ValueError:
        auto_lock = 5
    return {
        "user_name": raw.get("user_name", "Abdallah"),
        "user_title": raw.get("user_title", "Personal Money Hub"),
        "user_avatar": raw.get("user_avatar", "👤"),
        "currency": raw.get("currency", "EGP"),
        "lock_on_close": raw.get("lock_on_close", "1") == "1",
        "auto_lock_minutes": max(0, min(120, auto_lock)),
        "privacy_mode": raw.get("privacy_mode", "0") == "1",
        "pin_length": int(raw.get("pin_length", 4) or 4),
    }


def _fetch_profile_with_stats(conn):
    prof = _read_profile(conn)
    stats = conn.execute("""
        SELECT COUNT(*) AS tx_count, MIN(date) AS first_date
        FROM transactions
    """).fetchone()
    goals_count = conn.execute("SELECT COUNT(*) FROM savings_goals").fetchone()[0]
    wallets_count = conn.execute("SELECT COUNT(*) FROM wallets").fetchone()[0]
    prof["stats"] = {
        "total_transactions": int(stats["tx_count"] or 0),
        "member_since": stats["first_date"] or cairo_now().strftime("%Y-%m-%d"),
        "goals_count": int(goals_count or 0),
        "wallets_count": int(wallets_count or 0),
    }
    return prof


def _read_lockout_state(conn):
    raw = _read_raw_settings(conn)
    try:
        attempts = int(raw.get("pin_failed_attempts", 0) or 0)
    except ValueError:
        attempts = 0
    try:
        locked_until = float(raw.get("pin_locked_until", 0) or 0.0)
    except ValueError:
        locked_until = 0.0
    now_ts = time.time()
    retry_after = max(0, int(math.ceil(locked_until - now_ts))) if locked_until > now_ts else 0
    return attempts, locked_until, retry_after


def get_auth_meta():
    with db_conn() as conn:
        prof = _read_profile(conn)
        attempts, _, retry_after = _read_lockout_state(conn)
        return {
            "user_name": prof["user_name"],
            "user_avatar": prof["user_avatar"],
            "pin_length": prof["pin_length"],
            "lock_on_close": prof["lock_on_close"],
            "auto_lock_minutes": prof["auto_lock_minutes"],
            "lockout_retry_after": retry_after,
            "failed_attempts": attempts,
        }


def _verify_pin_in_conn(conn, pin_str):
    raw = _read_raw_settings(conn)
    stored_hash = raw.get("app_pin_hash")
    if not stored_hash:
        default_pin = str(os.environ.get("APP_PIN", "1199")).strip() or "1199"
        stored_hash = _hash_pin(default_pin)
        _set_setting(conn, "app_pin_hash", stored_hash)

    if _is_modern_pin_hash(stored_hash):
        return check_password_hash(stored_hash, pin_str)

    # Legacy SHA-256 fallback with transparent upgrade to strong salted hash
    if hmac.compare_digest(_legacy_hash_pin(pin_str), stored_hash):
        _set_setting(conn, "app_pin_hash", _hash_pin(pin_str))
        return True
    return False


def verify_pin(pin):
    pin_str = str(pin or "").strip()
    if not pin_str:
        return False
    with db_conn() as conn:
        return _verify_pin_in_conn(conn, pin_str)


def verify_pin_with_lockout(pin):
    """Verify PIN with persistent progressive delay and 5-attempt lockout."""
    pin_str = str(pin or "").strip()
    now_ts = time.time()

    with db_conn() as conn:
        attempts, locked_until, retry_after = _read_lockout_state(conn)
        if retry_after > 0:
            mins = retry_after // 60
            secs = retry_after % 60
            wait_txt = f"{mins}m {secs}s" if mins > 0 else f"{secs}s"
            return False, {
                "locked": True,
                "retry_after": retry_after,
                "attempts_remaining": max(0, MAX_PIN_ATTEMPTS - attempts),
                "error": f"Too many attempts. Try again in {wait_txt}.",
            }

        # Reset counter after a full lockout window expires
        if attempts >= MAX_PIN_ATTEMPTS and locked_until <= now_ts:
            attempts = 0
            _set_setting(conn, "pin_failed_attempts", 0)
            _set_setting(conn, "pin_locked_until", 0)

        if pin_str and _verify_pin_in_conn(conn, pin_str):
            _set_setting(conn, "pin_failed_attempts", 0)
            _set_setting(conn, "pin_locked_until", 0)
            return True, {
                "locked": False,
                "retry_after": 0,
                "attempts_remaining": MAX_PIN_ATTEMPTS,
            }

        # Record failed attempt
        attempts += 1
        if attempts >= MAX_PIN_ATTEMPTS:
            cooldown = PIN_LOCKOUT_SECONDS
        elif attempts == 4:
            cooldown = 15
        elif attempts == 3:
            cooldown = 5
        else:
            cooldown = 0

        new_locked_until = (now_ts + cooldown) if cooldown > 0 else 0
        _set_setting(conn, "pin_failed_attempts", attempts)
        _set_setting(conn, "pin_locked_until", new_locked_until)

        remaining = max(0, MAX_PIN_ATTEMPTS - attempts)
        if cooldown >= PIN_LOCKOUT_SECONDS:
            msg = "Too many failed attempts. App locked for 15 minutes."
        elif cooldown > 0:
            msg = f"Incorrect PIN. Wait {cooldown}s ({remaining} attempt{'s' if remaining != 1 else ''} left)."
        else:
            msg = f"Incorrect PIN ({remaining} attempts left)."

        return False, {
            "locked": cooldown > 0,
            "retry_after": cooldown,
            "attempts_remaining": remaining,
            "error": msg,
        }


def change_pin(current_pin, new_pin):
    new_str = str(new_pin or "").strip()
    if not verify_pin(current_pin):
        return False, "Current PIN is incorrect"
    if not new_str.isdigit() or not (4 <= len(new_str) <= 8):
        return False, "New PIN must be 4 to 8 digits"

    with db_conn() as conn:
        _set_setting(conn, "app_pin_hash", _hash_pin(new_str))
        _set_setting(conn, "pin_length", str(len(new_str)))
        _set_setting(conn, "pin_failed_attempts", "0")
        _set_setting(conn, "pin_locked_until", "0")
    return True, "PIN updated successfully"


def get_profile():
    with db_conn() as conn:
        return _fetch_profile_with_stats(conn)


def update_profile(data):
    def clean_auto_lock(v):
        try:
            n = int(float(v))
        except (ValueError, TypeError):
            n = 5
        return str(max(0, min(120, n)))

    allowed = {
        "user_name": lambda v: str(v).strip()[:40] or "User",
        "user_title": lambda v: str(v).strip()[:60] or "Personal Money Hub",
        "user_avatar": lambda v: str(v).strip()[:4] or "👤",
        "currency": lambda v: str(v).strip().upper()[:8] or "EGP",
        "lock_on_close": lambda v: "1" if str(v).lower() in ("1", "true", "yes", "on") else "0",
        "auto_lock_minutes": clean_auto_lock,
        "privacy_mode": lambda v: "1" if str(v).lower() in ("1", "true", "yes", "on") else "0",
    }
    with db_conn() as conn:
        for key, cleaner in allowed.items():
            if key in data:
                _set_setting(conn, key, cleaner(data[key]))
        return _fetch_profile_with_stats(conn)


def get_settings():
    with db_conn() as conn:
        return _read_settings(conn)


def update_settings(data):
    allowed = {
        "daily_limit_mode": lambda v: v if v in ("manual", "auto") else "manual",
        "daily_limit_amount": lambda v: str(max(0.0, float(v))),
        "monthly_budget": lambda v: str(max(0.0, float(v))),
        "daily_rollover": lambda v: "1" if str(v).lower() in ("1", "true", "yes", "on") else "0",
    }
    with db_conn() as conn:
        for key, cleaner in allowed.items():
            if key in data:
                _set_setting(conn, key, cleaner(data[key]))
        return _read_settings(conn)


# -------------------- WALLETS & TRANSFERS --------------------

def _compute_wallets(conn):
    wallets = [dict(r) for r in conn.execute("SELECT * FROM wallets ORDER BY is_default DESC, id ASC").fetchall()]
    if not wallets:
        return []

    tx_rows = conn.execute("""
        SELECT
            wallet_id,
            COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS total_income,
            COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS total_expense,
            COUNT(*) AS tx_count
        FROM transactions
        WHERE wallet_id IS NOT NULL
        GROUP BY wallet_id
    """).fetchall()
    tx_map = {int(r["wallet_id"]): dict(r) for r in tx_rows}

    out_rows = conn.execute("""
        SELECT from_wallet_id, COALESCE(SUM(amount + COALESCE(fee, 0)), 0) AS total_out
        FROM wallet_transfers
        GROUP BY from_wallet_id
    """).fetchall()
    out_map = {int(r["from_wallet_id"]): float(r["total_out"] or 0) for r in out_rows}

    in_rows = conn.execute("""
        SELECT to_wallet_id, COALESCE(SUM(amount), 0) AS total_in
        FROM wallet_transfers
        GROUP BY to_wallet_id
    """).fetchall()
    in_map = {int(r["to_wallet_id"]): float(r["total_in"] or 0) for r in in_rows}

    result = []
    for w in wallets:
        wid = int(w["id"])
        tx_info = tx_map.get(wid, {})
        inc = float(tx_info.get("total_income", 0.0) or 0.0)
        exp = float(tx_info.get("total_expense", 0.0) or 0.0)
        tr_in = in_map.get(wid, 0.0)
        tr_out = out_map.get(wid, 0.0)
        init_bal = float(w.get("initial_balance", 0.0) or 0.0)
        balance = round(init_bal + inc - exp + tr_in - tr_out, 2)

        w.update({
            "initial_balance": round(init_bal, 2),
            "is_default": bool(w.get("is_default", 0)),
            "total_income": round(inc, 2),
            "total_expense": round(exp, 2),
            "transfer_in": round(tr_in, 2),
            "transfer_out": round(tr_out, 2),
            "tx_count": int(tx_info.get("tx_count", 0) or 0),
            "balance": balance,
        })
        result.append(w)

    return result


def get_wallets():
    with db_conn() as conn:
        return _compute_wallets(conn)


def add_wallet(name, icon="💵", color="#10B981", initial_balance=0.0, is_default=False):
    # Negative initial balance is explicitly allowed (e.g. borrowed / credit starting balance)
    with db_conn() as conn:
        cur = conn.cursor()
        if is_default:
            cur.execute("UPDATE wallets SET is_default = 0")
        cur.execute(
            "INSERT INTO wallets (name, icon, color, initial_balance, is_default) VALUES (?, ?, ?, ?, ?)",
            (
                name.strip(),
                (icon or "💵").strip(),
                (color or "#10B981").strip(),
                round(float(initial_balance or 0.0), 2),
                1 if is_default else 0,
            )
        )
        return cur.lastrowid


def update_wallet(wallet_id, name, icon="💵", color="#10B981", initial_balance=0.0, is_default=False):
    with db_conn() as conn:
        cur = conn.cursor()
        if is_default:
            cur.execute("UPDATE wallets SET is_default = 0")
        cur.execute(
            """
            UPDATE wallets
            SET name = ?, icon = ?, color = ?, initial_balance = ?, is_default = ?
            WHERE id = ?
            """,
            (
                name.strip(),
                (icon or "💵").strip(),
                (color or "#10B981").strip(),
                round(float(initial_balance or 0.0), 2),
                1 if is_default else 0,
                wallet_id,
            )
        )


def delete_wallet(wallet_id):
    with db_conn() as conn:
        cur = conn.cursor()
        count = cur.execute("SELECT COUNT(*) FROM wallets").fetchone()[0]
        if count <= 1:
            raise ValueError("Cannot delete the last wallet")

        tx_cnt = cur.execute("SELECT COUNT(*) FROM transactions WHERE wallet_id = ?", (wallet_id,)).fetchone()[0]
        tr_cnt = cur.execute(
            "SELECT COUNT(*) FROM wallet_transfers WHERE from_wallet_id = ? OR to_wallet_id = ?",
            (wallet_id, wallet_id)
        ).fetchone()[0]
        if tx_cnt > 0 or tr_cnt > 0:
            raise ValueError("Cannot delete a wallet that has transactions or transfers")

        row = cur.execute("SELECT is_default FROM wallets WHERE id = ?", (wallet_id,)).fetchone()
        if not row:
            return

        cur.execute("UPDATE recurring_bills SET wallet_id = NULL WHERE wallet_id = ?", (wallet_id,))
        cur.execute("UPDATE quick_templates SET wallet_id = NULL WHERE wallet_id = ?", (wallet_id,))
        cur.execute("UPDATE debt_payments SET wallet_id = NULL WHERE wallet_id = ?", (wallet_id,))
        cur.execute("DELETE FROM wallets WHERE id = ?", (wallet_id,))

        if row["is_default"]:
            first = cur.execute("SELECT id FROM wallets ORDER BY id ASC LIMIT 1").fetchone()
            if first:
                cur.execute("UPDATE wallets SET is_default = 1 WHERE id = ?", (first["id"],))


def _fetch_transfers(conn, month=None, limit=50):
    query = """
        SELECT
            wt.*,
            wf.name AS from_wallet_name, wf.icon AS from_wallet_icon, wf.color AS from_wallet_color,
            wto.name AS to_wallet_name, wto.icon AS to_wallet_icon, wto.color AS to_wallet_color
        FROM wallet_transfers wt
        JOIN wallets wf ON wt.from_wallet_id = wf.id
        JOIN wallets wto ON wt.to_wallet_id = wto.id
        WHERE 1=1
    """
    params = []
    if month:
        query += " AND wt.date LIKE ?"
        params.append(f"{month}%")
    query += " ORDER BY wt.date DESC, wt.id DESC LIMIT ?"
    params.append(int(limit))
    rows = conn.execute(query, params).fetchall()
    return [dict(r) for r in rows]


def get_transfers(month=None, limit=50):
    with db_conn() as conn:
        return _fetch_transfers(conn, month=month, limit=limit)


def add_transfer(from_wallet_id, to_wallet_id, amount, fee=0.0, note="", date_str=None, allow_overdraft=False):
    from_id = int(from_wallet_id)
    to_id = int(to_wallet_id)
    if from_id == to_id:
        raise ValueError("Source and destination wallets must be different")
    amt = round(float(amount), 2)
    fee_val = round(max(0.0, float(fee or 0.0)), 2)
    if amt <= 0:
        raise ValueError("Transfer amount must be positive")
    _, clean_date = parse_date_str(date_str)

    with db_conn() as conn:
        _check_wallet_overdraft(conn, from_id, amt + fee_val, allow_overdraft=allow_overdraft)
        cur = conn.cursor()
        cur.execute(
            """
            INSERT INTO wallet_transfers (from_wallet_id, to_wallet_id, amount, fee, note, date)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (from_id, to_id, amt, fee_val, (note or "").strip(), clean_date)
        )
        return cur.lastrowid


def delete_transfer(transfer_id):
    with db_conn() as conn:
        conn.execute("DELETE FROM wallet_transfers WHERE id = ?", (transfer_id,))


# -------------------- DAILY LIMIT --------------------

def _compute_daily_limit_status(conn):
    cfg = _read_settings(conn)
    now = cairo_now()
    today = now.date()
    today_str = today.strftime("%Y-%m-%d")
    yesterday_str = (today - timedelta(days=1)).strftime("%Y-%m-%d")
    month_prefix = today.strftime("%Y-%m")
    days_in_month = calendar.monthrange(today.year, today.month)[1]
    remaining_days = max(1, days_in_month - today.day + 1)

    cur = conn.cursor()

    spent_today = float(cur.execute(
        "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'expense' AND date = ?",
        (today_str,)
    ).fetchone()[0] or 0)

    spent_month_before_today = float(cur.execute(
        "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'expense' AND date LIKE ? AND date < ?",
        (f"{month_prefix}%", today_str)
    ).fetchone()[0] or 0)

    spent_yesterday = float(cur.execute(
        "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'expense' AND date = ?",
        (yesterday_str,)
    ).fetchone()[0] or 0)

    has_prior_activity = cur.execute(
        "SELECT COUNT(*) FROM transactions WHERE type = 'expense' AND date < ?",
        (today_str,)
    ).fetchone()[0] > 0

    mode = cfg["daily_limit_mode"]
    rollover_amount = 0.0

    if mode == "auto":
        remaining_budget = max(0.0, cfg["monthly_budget"] - spent_month_before_today)
        base_limit = round(remaining_budget / remaining_days, 2)
        effective_limit = base_limit
    else:
        base_limit = round(cfg["daily_limit_amount"], 2)
        if cfg["daily_rollover"] and has_prior_activity:
            rollover_amount = max(0.0, round(base_limit - spent_yesterday, 2))
        effective_limit = round(base_limit + rollover_amount, 2)

    remaining_today = round(effective_limit - spent_today, 2)
    percent_used = round((spent_today / effective_limit) * 100, 1) if effective_limit > 0 else (100.0 if spent_today > 0 else 0.0)

    thirty_days_ago = (today - timedelta(days=29)).strftime("%Y-%m-%d")
    rows = cur.execute("""
        SELECT date, COALESCE(SUM(amount), 0) AS total
        FROM transactions
        WHERE type = 'expense' AND date >= ? AND date <= ?
        GROUP BY date
    """, (thirty_days_ago, today_str)).fetchall()

    first_row = cur.execute("SELECT MIN(date) AS first_date FROM transactions WHERE type = 'expense'").fetchone()
    daily_map = {r["date"]: float(r["total"] or 0) for r in rows}

    last_7_days = []
    for offset in range(6, -1, -1):
        d = today - timedelta(days=offset)
        d_str = d.strftime("%Y-%m-%d")
        amt = round(daily_map.get(d_str, 0.0), 2)
        ref_limit = effective_limit if offset == 0 else base_limit
        if ref_limit <= 0:
            status = "neutral"
        elif amt > ref_limit:
            status = "over"
        elif amt >= ref_limit * 0.8:
            status = "near"
        else:
            status = "under"
        last_7_days.append({
            "date": d_str,
            "day": d.strftime("%a"),
            "spent": amt,
            "status": status,
            "is_today": offset == 0
        })

    streak = 0
    first_date_str = first_row["first_date"] if first_row and first_row["first_date"] else None
    if base_limit > 0 and first_date_str:
        try:
            first_date = datetime.strptime(str(first_date_str)[:10], "%Y-%m-%d").date()
            max_days = min(30, max(1, (today - first_date).days + 1))
        except (ValueError, TypeError):
            max_days = 1
        for offset in range(0, max_days):
            d = today - timedelta(days=offset)
            d_str = d.strftime("%Y-%m-%d")
            amt = daily_map.get(d_str, 0.0)
            ref_limit = effective_limit if offset == 0 else base_limit
            if amt <= ref_limit:
                streak += 1
            else:
                break

    return {
        "mode": mode,
        "base_limit": base_limit,
        "manual_limit": round(cfg["daily_limit_amount"], 2),
        "rollover_enabled": cfg["daily_rollover"],
        "rollover_amount": rollover_amount,
        "effective_limit": effective_limit,
        "monthly_budget": cfg["monthly_budget"],
        "spent_today": round(spent_today, 2),
        "remaining_today": remaining_today,
        "percent_used": percent_used,
        "remaining_days_in_month": remaining_days,
        "streak": streak,
        "last_7_days": last_7_days,
        "today": today_str,
    }


def get_daily_limit_status():
    with db_conn() as conn:
        return _compute_daily_limit_status(conn)


# -------------------- CATEGORIES & CATEGORY BUDGETS --------------------

def _fetch_categories(conn, cat_type=None):
    if cat_type:
        rows = conn.execute(
            "SELECT * FROM categories WHERE type = ? ORDER BY id ASC",
            (cat_type,)
        ).fetchall()
    else:
        rows = conn.execute("SELECT * FROM categories ORDER BY type ASC, id ASC").fetchall()
    result = []
    for r in rows:
        item = dict(r)
        item["monthly_budget"] = round(float(item.get("monthly_budget", 0) or 0), 2)
        result.append(item)
    return result


def get_categories(cat_type=None):
    with db_conn() as conn:
        return _fetch_categories(conn, cat_type)


def add_category(name, icon, color, cat_type="expense", monthly_budget=0.0):
    with db_conn() as conn:
        cur = conn.cursor()
        budget_val = round(max(0.0, float(monthly_budget or 0.0)), 2) if cat_type == "expense" else 0.0
        cur.execute(
            "INSERT INTO categories (name, icon, color, type, monthly_budget) VALUES (?, ?, ?, ?, ?)",
            (name.strip(), icon.strip() or "📌", color.strip() or "#10B981", cat_type, budget_val)
        )
        new_id = cur.lastrowid
        row = conn.execute("SELECT * FROM categories WHERE id = ?", (new_id,)).fetchone()
        return dict(row)


def update_category(cat_id, name=None, icon=None, color=None, monthly_budget=None):
    with db_conn() as conn:
        row = conn.execute("SELECT * FROM categories WHERE id = ?", (cat_id,)).fetchone()
        if not row:
            return None
        new_name = name.strip() if name is not None and str(name).strip() else row["name"]
        new_icon = icon.strip() if icon is not None and str(icon).strip() else row["icon"]
        new_color = color.strip() if color is not None and str(color).strip() else row["color"]
        if monthly_budget is not None:
            new_budget = round(max(0.0, float(monthly_budget or 0.0)), 2) if row["type"] == "expense" else 0.0
        else:
            new_budget = float(row["monthly_budget"] or 0.0)

        conn.execute(
            "UPDATE categories SET name = ?, icon = ?, color = ?, monthly_budget = ? WHERE id = ?",
            (new_name, new_icon, new_color, new_budget, cat_id)
        )
        updated = conn.execute("SELECT * FROM categories WHERE id = ?", (cat_id,)).fetchone()
        return dict(updated)


def set_category_budget(cat_id, monthly_budget):
    return update_category(cat_id, monthly_budget=monthly_budget)


def delete_category(cat_id):
    with db_conn() as conn:
        conn.execute("UPDATE transactions SET category_id = NULL WHERE category_id = ?", (cat_id,))
        conn.execute("UPDATE recurring_bills SET category_id = NULL WHERE category_id = ?", (cat_id,))
        conn.execute("UPDATE quick_templates SET category_id = NULL WHERE category_id = ?", (cat_id,))
        conn.execute("DELETE FROM categories WHERE id = ?", (cat_id,))


def _compute_category_budgets(conn, month_str=None):
    year, month_num, m_str = parse_month_str(month_str)
    days_in_month = calendar.monthrange(year, month_num)[1]
    now = cairo_now()
    is_current_month = (year == now.year and month_num == now.month)
    elapsed_days = max(1, now.day) if is_current_month else days_in_month
    remaining_days = max(1, days_in_month - now.day + 1) if is_current_month else 0

    cats = conn.execute("""
        SELECT * FROM categories
        WHERE type = 'expense' AND COALESCE(monthly_budget, 0) > 0
        ORDER BY monthly_budget DESC, id ASC
    """).fetchall()

    spent_rows = conn.execute("""
        SELECT category_id, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
        FROM transactions
        WHERE type = 'expense' AND date LIKE ? AND category_id IS NOT NULL
        GROUP BY category_id
    """, (f"{m_str}%",)).fetchall()
    spent_map = {int(r["category_id"]): {"total": float(r["total"] or 0), "cnt": int(r["cnt"] or 0)} for r in spent_rows}

    items = []
    total_budgeted = 0.0
    total_spent = 0.0
    exceeded_count = 0
    warning_count = 0

    for c in cats:
        cid = int(c["id"])
        budget = round(float(c["monthly_budget"] or 0), 2)
        info = spent_map.get(cid, {"total": 0.0, "cnt": 0})
        spent = round(info["total"], 2)
        remaining = round(budget - spent, 2)
        pct = round((spent / budget) * 100, 1) if budget > 0 else 0.0

        projected = round((spent / elapsed_days) * days_in_month, 2) if is_current_month else spent
        daily_safe = round(max(0.0, remaining) / remaining_days, 2) if (is_current_month and remaining_days > 0) else 0.0

        if spent > budget:
            status = "exceeded"
            exceeded_count += 1
        elif pct >= 80:
            status = "warning"
            warning_count += 1
        else:
            status = "safe"

        total_budgeted += budget
        total_spent += spent

        items.append({
            "id": cid,
            "name": c["name"],
            "icon": c["icon"],
            "color": c["color"],
            "budget": budget,
            "spent": spent,
            "remaining": remaining,
            "percent_used": pct,
            "tx_count": info["cnt"],
            "status": status,
            "daily_safe_spend": daily_safe,
            "projected_spend": projected,
            "will_exceed": is_current_month and spent <= budget and projected > budget,
        })

    items.sort(key=lambda x: x["percent_used"], reverse=True)
    overall_pct = round((total_spent / total_budgeted) * 100, 1) if total_budgeted > 0 else 0.0

    return {
        "month": m_str,
        "total_budgeted": round(total_budgeted, 2),
        "total_spent": round(total_spent, 2),
        "total_remaining": round(total_budgeted - total_spent, 2),
        "overall_percent": overall_pct,
        "exceeded_count": exceeded_count,
        "warning_count": warning_count,
        "items": items,
    }


def get_category_budgets_status(month_str=None):
    with db_conn() as conn:
        return _compute_category_budgets(conn, month_str)


# -------------------- RECURRING BILLS & SUBSCRIPTIONS --------------------

def _compute_recurring_bills(conn):
    today = cairo_now().date()
    rows = conn.execute("""
        SELECT
            rb.*,
            c.name AS category_name, c.icon AS category_icon, c.color AS category_color,
            w.name AS wallet_name, w.icon AS wallet_icon
        FROM recurring_bills rb
        LEFT JOIN categories c ON rb.category_id = c.id
        LEFT JOIN wallets w ON rb.wallet_id = w.id
        ORDER BY rb.is_active DESC, rb.due_day ASC, rb.id DESC
    """).fetchall()

    bills = []
    monthly_commitment = 0.0
    paid_this_month = 0.0
    remaining_this_month = 0.0
    overdue_count = 0
    due_soon_count = 0

    for r in rows:
        b = dict(r)
        freq = (b.get("frequency") or "monthly").lower()
        amt = round(float(b["amount"] or 0), 2)
        due_day = int(b.get("due_day") or 1)
        is_active = bool(b.get("is_active", 1))
        current_period = _get_period_key(freq, today)
        is_paid_current = (b.get("last_paid_period") == current_period)

        if freq == "weekly":
            wd = max(0, min(6, due_day))
            week_start = today - timedelta(days=today.weekday())
            due_date = week_start + timedelta(days=wd)
            next_due_date = due_date + timedelta(days=7) if is_paid_current else due_date
            monthly_equiv = amt * 4.33
        elif freq == "yearly":
            dm = max(1, min(12, int(b.get("due_month") or today.month)))
            max_d = calendar.monthrange(today.year, dm)[1]
            dd = max(1, min(max_d, due_day))
            due_date = datetime(today.year, dm, dd).date()
            if is_paid_current or (b.get("last_paid_date") is None and (today - due_date).days > 30):
                next_max_d = calendar.monthrange(today.year + 1, dm)[1]
                next_due_date = datetime(today.year + 1, dm, min(next_max_d, due_day)).date()
            else:
                next_due_date = due_date
            monthly_equiv = amt / 12.0
        else:  # monthly
            max_d = calendar.monthrange(today.year, today.month)[1]
            dd = max(1, min(max_d, due_day))
            due_date = datetime(today.year, today.month, dd).date()
            if is_paid_current:
                ny, nm = shift_month(today.year, today.month, 1)
                n_max_d = calendar.monthrange(ny, nm)[1]
                next_due_date = datetime(ny, nm, min(n_max_d, due_day)).date()
            else:
                next_due_date = due_date
            monthly_equiv = amt

        days_until = (next_due_date - today).days
        if not is_active:
            status = "paused"
        elif is_paid_current:
            status = "paid"
        elif days_until < 0:
            status = "overdue"
            overdue_count += 1
        elif days_until <= 3:
            status = "due_soon"
            due_soon_count += 1
        else:
            status = "upcoming"

        in_this_cycle_window = (
            freq == "monthly"
            or freq == "weekly"
            or (freq == "yearly" and int(b.get("due_month") or 0) == today.month)
        )

        # Keep paid_this_month accurate even if the bill was later paused
        if is_paid_current and in_this_cycle_window:
            paid_this_month += amt
        elif is_active and in_this_cycle_window:
            remaining_this_month += amt

        if is_active:
            monthly_commitment += monthly_equiv

        b.update({
            "amount": amt,
            "is_active": is_active,
            "is_paid_current": is_paid_current,
            "current_period": current_period,
            "due_date": next_due_date.strftime("%Y-%m-%d"),
            "days_until_due": days_until,
            "status": status,
            "monthly_equivalent": round(monthly_equiv, 2),
        })
        bills.append(b)

    status_rank = {"overdue": 0, "due_soon": 1, "upcoming": 2, "paid": 3, "paused": 4}
    bills.sort(key=lambda x: (status_rank.get(x["status"], 5), x["days_until_due"]))

    return {
        "bills": bills,
        "active_count": sum(1 for b in bills if b["is_active"]),
        "overdue_count": overdue_count,
        "due_soon_count": due_soon_count,
        "monthly_commitment": round(monthly_commitment, 2),
        "paid_this_month": round(paid_this_month, 2),
        "remaining_this_month": round(remaining_this_month, 2),
    }


def get_recurring_bills():
    with db_conn() as conn:
        return _compute_recurring_bills(conn)


def add_recurring_bill(
    title, amount, category_id=None, wallet_id=None,
    frequency="monthly", due_day=1, due_month=None, icon="📅", color="#6366F1"
):
    freq = frequency if frequency in ("monthly", "weekly", "yearly") else "monthly"
    dd = max(0 if freq == "weekly" else 1, min(6 if freq == "weekly" else 31, int(due_day if due_day is not None else 1)))
    dm = max(1, min(12, int(due_month))) if (freq == "yearly" and due_month) else None

    with db_conn() as conn:
        cur = conn.cursor()
        wid = wallet_id if wallet_id is not None else _get_default_wallet_id(conn)
        cur.execute(
            """
            INSERT INTO recurring_bills (title, amount, category_id, wallet_id, frequency, due_day, due_month, icon, color, is_active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
            """,
            (title.strip(), round(float(amount), 2), category_id, wid, freq, dd, dm, (icon or "📅").strip(), (color or "#6366F1").strip())
        )
        return cur.lastrowid


def update_recurring_bill(
    bill_id, title, amount, category_id=None, wallet_id=None,
    frequency="monthly", due_day=1, due_month=None, icon="📅", color="#6366F1", is_active=True
):
    freq = frequency if frequency in ("monthly", "weekly", "yearly") else "monthly"
    dd = max(0 if freq == "weekly" else 1, min(6 if freq == "weekly" else 31, int(due_day if due_day is not None else 1)))
    dm = max(1, min(12, int(due_month))) if (freq == "yearly" and due_month) else None

    with db_conn() as conn:
        conn.execute(
            """
            UPDATE recurring_bills
            SET title = ?, amount = ?, category_id = ?, wallet_id = ?, frequency = ?, due_day = ?, due_month = ?, icon = ?, color = ?, is_active = ?
            WHERE id = ?
            """,
            (
                title.strip(), round(float(amount), 2), category_id, wallet_id,
                freq, dd, dm, (icon or "📅").strip(), (color or "#6366F1").strip(),
                1 if is_active else 0, bill_id
            )
        )


def pay_recurring_bill(bill_id, amount=None, wallet_id=None, date_str=None, allow_overdraft=False):
    pay_dt, clean_date = parse_date_str(date_str)
    with db_conn() as conn:
        cur = conn.cursor()
        bill = cur.execute("SELECT * FROM recurring_bills WHERE id = ?", (bill_id,)).fetchone()
        if not bill:
            return None

        pay_amt = round(float(amount if amount not in (None, "") else bill["amount"]), 2)
        if pay_amt <= 0:
            raise ValueError("Payment amount must be positive")

        wid = wallet_id if wallet_id is not None else (bill["wallet_id"] or _get_default_wallet_id(conn))
        _check_wallet_overdraft(conn, wid, pay_amt, allow_overdraft=allow_overdraft)

        cat_id = bill["category_id"]
        if cat_id is None:
            bc = cur.execute("SELECT id FROM categories WHERE LOWER(name) LIKE '%bill%' AND type='expense' LIMIT 1").fetchone()
            cat_id = bc["id"] if bc else None

        cur.execute(
            "INSERT INTO transactions (title, amount, type, category_id, wallet_id, date) VALUES (?, ?, 'expense', ?, ?, ?)",
            (bill["title"], pay_amt, cat_id, wid, clean_date)
        )
        tx_id = cur.lastrowid

        period_key = _get_period_key(bill["frequency"], pay_dt)
        cur.execute(
            "UPDATE recurring_bills SET last_paid_date = ?, last_paid_period = ?, last_paid_tx_id = ? WHERE id = ?",
            (clean_date, period_key, tx_id, bill_id)
        )
        return {"transaction_id": tx_id, "paid_date": clean_date, "period": period_key}


def toggle_recurring_bill(bill_id):
    with db_conn() as conn:
        cur = conn.cursor()
        row = cur.execute("SELECT is_active FROM recurring_bills WHERE id = ?", (bill_id,)).fetchone()
        if row:
            cur.execute("UPDATE recurring_bills SET is_active = ? WHERE id = ?", (0 if row["is_active"] else 1, bill_id))


def delete_recurring_bill(bill_id):
    with db_conn() as conn:
        conn.execute("DELETE FROM recurring_bills WHERE id = ?", (bill_id,))


# -------------------- QUICK-ADD TEMPLATES --------------------

def _fetch_quick_templates(conn):
    rows = conn.execute("""
        SELECT
            qt.*,
            c.name AS category_name, c.icon AS category_icon, c.color AS category_color,
            w.name AS wallet_name, w.icon AS wallet_icon
        FROM quick_templates qt
        LEFT JOIN categories c ON qt.category_id = c.id
        LEFT JOIN wallets w ON qt.wallet_id = w.id
        ORDER BY qt.usage_count DESC, qt.sort_order ASC, qt.id ASC
    """).fetchall()
    return [dict(r) for r in rows]


def get_quick_templates():
    with db_conn() as conn:
        return _fetch_quick_templates(conn)


def add_quick_template(title, amount, tx_type="expense", category_id=None, wallet_id=None, icon="⚡"):
    if tx_type not in ("expense", "income"):
        tx_type = "expense"
    with db_conn() as conn:
        cur = conn.cursor()
        wid = wallet_id if wallet_id is not None else _get_default_wallet_id(conn)
        cur.execute(
            """
            INSERT INTO quick_templates (title, amount, type, category_id, wallet_id, icon)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (title.strip(), round(float(amount), 2), tx_type, category_id, wid, (icon or "⚡").strip())
        )
        return cur.lastrowid


def update_quick_template(tpl_id, title, amount, tx_type="expense", category_id=None, wallet_id=None, icon="⚡"):
    if tx_type not in ("expense", "income"):
        tx_type = "expense"
    with db_conn() as conn:
        conn.execute(
            """
            UPDATE quick_templates
            SET title = ?, amount = ?, type = ?, category_id = ?, wallet_id = ?, icon = ?
            WHERE id = ?
            """,
            (title.strip(), round(float(amount), 2), tx_type, category_id, wallet_id, (icon or "⚡").strip(), tpl_id)
        )


def delete_quick_template(tpl_id):
    with db_conn() as conn:
        conn.execute("DELETE FROM quick_templates WHERE id = ?", (tpl_id,))


def use_quick_template(tpl_id, amount=None, title=None, wallet_id=None, date_str=None, allow_overdraft=False):
    _, clean_date = parse_date_str(date_str)
    with db_conn() as conn:
        cur = conn.cursor()
        tpl = cur.execute("SELECT * FROM quick_templates WHERE id = ?", (tpl_id,)).fetchone()
        if not tpl:
            return None

        final_title = str(title).strip() if title and str(title).strip() else tpl["title"]
        final_amount = round(float(amount if amount not in (None, "") else tpl["amount"]), 2)
        if final_amount <= 0:
            raise ValueError("Amount must be positive")
        final_wallet = wallet_id if wallet_id is not None else (tpl["wallet_id"] or _get_default_wallet_id(conn))

        if tpl["type"] == "expense":
            _check_wallet_overdraft(conn, final_wallet, final_amount, allow_overdraft=allow_overdraft)

        cur.execute(
            "INSERT INTO transactions (title, amount, type, category_id, wallet_id, date) VALUES (?, ?, ?, ?, ?, ?)",
            (final_title, final_amount, tpl["type"], tpl["category_id"], final_wallet, clean_date)
        )
        tx_id = cur.lastrowid
        cur.execute("UPDATE quick_templates SET usage_count = usage_count + 1 WHERE id = ?", (tpl_id,))
        return tx_id


# -------------------- TRANSACTIONS --------------------

def _fetch_transactions(conn, month=None, date_str=None, category_id=None, wallet_id=None, tx_type=None, search=None):
    query = """
        SELECT
            t.*,
            c.name AS category_name, c.icon AS category_icon, c.color AS category_color,
            w.name AS wallet_name, w.icon AS wallet_icon, w.color AS wallet_color
        FROM transactions t
        LEFT JOIN categories c ON t.category_id = c.id
        LEFT JOIN wallets w ON t.wallet_id = w.id
        WHERE 1=1
    """
    params = []
    if date_str:
        query += " AND t.date = ?"
        params.append(date_str)
    elif month:
        query += " AND t.date LIKE ?"
        params.append(f"{month}%")
    if category_id is not None:
        query += " AND t.category_id = ?"
        params.append(category_id)
    if wallet_id is not None:
        query += " AND t.wallet_id = ?"
        params.append(wallet_id)
    if tx_type in ("expense", "income"):
        query += " AND t.type = ?"
        params.append(tx_type)
    if search:
        query += " AND (LOWER(t.title) LIKE ? OR LOWER(COALESCE(c.name, '')) LIKE ? OR LOWER(COALESCE(w.name, '')) LIKE ?)"
        term = f"%{search.lower()}%"
        params.extend([term, term, term])

    query += " ORDER BY t.date DESC, t.id DESC"
    rows = conn.execute(query, params).fetchall()
    return [dict(r) for r in rows]


def get_transactions(month=None, date_str=None, category_id=None, wallet_id=None, tx_type=None, search=None):
    with db_conn() as conn:
        return _fetch_transactions(
            conn,
            month=month,
            date_str=date_str,
            category_id=category_id,
            wallet_id=wallet_id,
            tx_type=tx_type,
            search=search,
        )


def add_transaction(title, amount, tx_type, category_id, date_str, wallet_id=None, allow_overdraft=False):
    amt = round(float(amount), 2)
    with db_conn() as conn:
        cur = conn.cursor()
        wid = wallet_id if wallet_id is not None else _get_default_wallet_id(conn)
        if tx_type == "expense":
            _check_wallet_overdraft(conn, wid, amt, allow_overdraft=allow_overdraft)
        cur.execute(
            "INSERT INTO transactions (title, amount, type, category_id, wallet_id, date) VALUES (?, ?, ?, ?, ?, ?)",
            (title.strip(), amt, tx_type, category_id, wid, date_str)
        )
        return cur.lastrowid


def update_transaction(tx_id, title, amount, tx_type, category_id, date_str, wallet_id=None, allow_overdraft=False):
    amt = round(float(amount), 2)
    with db_conn() as conn:
        wid = wallet_id if wallet_id is not None else _get_default_wallet_id(conn)
        if tx_type == "expense" and not allow_overdraft:
            old = conn.execute(
                "SELECT amount, type, wallet_id FROM transactions WHERE id = ?",
                (tx_id,)
            ).fetchone()
            adjustment = 0.0
            if old and old["wallet_id"] == wid:
                old_amt = float(old["amount"] or 0.0)
                adjustment = old_amt if old["type"] == "expense" else -old_amt
            _check_wallet_overdraft(conn, wid, amt, allow_overdraft=False, balance_adjustment=adjustment)

        conn.execute(
            "UPDATE transactions SET title = ?, amount = ?, type = ?, category_id = ?, wallet_id = ?, date = ? WHERE id = ?",
            (title.strip(), amt, tx_type, category_id, wid, date_str, tx_id)
        )


def delete_transaction(tx_id):
    with db_conn() as conn:
        conn.execute("UPDATE debt_payments SET linked_tx_id = NULL WHERE linked_tx_id = ?", (tx_id,))
        # Reset recurring bill paid state if its linked payment transaction is deleted
        conn.execute(
            """
            UPDATE recurring_bills
            SET last_paid_date = NULL, last_paid_period = NULL, last_paid_tx_id = NULL
            WHERE last_paid_tx_id = ?
            """,
            (tx_id,)
        )
        conn.execute("DELETE FROM transactions WHERE id = ?", (tx_id,))


# -------------------- DASHBOARD, BOOTSTRAP & CATEGORY DEEP-DIVE --------------------

def _build_dashboard_data(conn, month_str=None, wallets=None, recurring_info=None, profile=None):
    year, month_num, m_str = parse_month_str(month_str)
    cur = conn.cursor()

    totals = cur.execute("""
        SELECT
            COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
            COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
        FROM transactions
        WHERE date LIKE ?
    """, (f"{m_str}%",)).fetchone()

    total_income = round(float(totals["income"] or 0), 2)
    total_expense = round(float(totals["expense"] or 0), 2)
    month_balance = round(total_income - total_expense, 2)
    savings_rate = round(((total_income - total_expense) / total_income) * 100, 1) if total_income > 0 else 0.0

    if wallets is None:
        wallets = _compute_wallets(conn)
    if wallets:
        overall_balance = round(sum(float(w["balance"] or 0) for w in wallets), 2)
    else:
        all_totals = cur.execute("""
            SELECT
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
                COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
            FROM transactions
        """).fetchone()
        overall_balance = round(float(all_totals["income"] or 0) - float(all_totals["expense"] or 0), 2)

    cat_rows = cur.execute("""
        SELECT
            COALESCE(c.id, 0) AS id,
            COALESCE(c.name, 'Uncategorized') AS name,
            COALESCE(c.icon, '📌') AS icon,
            COALESCE(c.color, '#64748B') AS color,
            COALESCE(c.type, 'expense') AS type,
            COALESCE(c.monthly_budget, 0) AS monthly_budget,
            COUNT(t.id) AS count,
            ROUND(COALESCE(SUM(t.amount), 0), 2) AS total
        FROM transactions t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.type = 'expense' AND t.date LIKE ?
        GROUP BY COALESCE(c.id, 0)
        ORDER BY total DESC
    """, (f"{m_str}%",)).fetchall()

    category_breakdown = []
    for r in cat_rows:
        item = dict(r)
        budget = round(float(item.get("monthly_budget") or 0.0), 2)
        total_val = float(item.get("total") or 0.0)
        item["monthly_budget"] = budget
        item["total"] = round(total_val, 2)
        item["percentage"] = round((total_val / total_expense) * 100, 1) if total_expense > 0 else 0.0
        item["budget_percent"] = round((total_val / budget) * 100, 1) if budget > 0 else None
        category_breakdown.append(item)

    monthly_trend = []
    for delta in range(-5, 1):
        ty, tm = shift_month(year, month_num, delta)
        tm_str = f"{ty:04d}-{tm:02d}"
        row = cur.execute("""
            SELECT
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
                COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
            FROM transactions
            WHERE date LIKE ?
        """, (f"{tm_str}%",)).fetchone()
        monthly_trend.append({
            "month": tm_str,
            "label": f"{MONTH_SHORT[tm]} {str(ty)[2:]}",
            "income": round(float(row["income"] or 0), 2),
            "expense": round(float(row["expense"] or 0), 2),
        })

    now = cairo_now()
    if year == now.year and month_num == now.month:
        elapsed_days = max(1, now.day)
    else:
        elapsed_days = calendar.monthrange(year, month_num)[1]
    daily_avg = round(total_expense / elapsed_days, 2)

    debt_rows = cur.execute("SELECT direction, amount, paid_amount FROM debts WHERE is_paid = 0").fetchall()
    total_credit = 0.0
    total_debit = 0.0
    for d in debt_rows:
        rem = max(0.0, float(d["amount"] or 0.0) - float(d["paid_amount"] or 0.0))
        if _normalize_direction(d["direction"]) == "credit":
            total_credit += rem
        else:
            total_debit += rem

    goal_row = cur.execute("""
        SELECT
            COALESCE(SUM(current_amount), 0) AS saved,
            COALESCE(SUM(target_amount), 0) AS target,
            COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN current_amount >= target_amount AND target_amount > 0 THEN 1 ELSE 0 END), 0) AS completed_count
        FROM savings_goals
    """).fetchone()

    if recurring_info is None:
        recurring_info = _compute_recurring_bills(conn)
    if profile is None:
        profile = _read_profile(conn)

    return {
        "month": m_str,
        "month_label": f"{MONTH_SHORT[month_num]} {year}",
        "total_income": total_income,
        "total_expense": total_expense,
        "month_balance": month_balance,
        "overall_balance": overall_balance,
        "savings_rate": savings_rate,
        "daily_avg": daily_avg,
        "wallets": wallets,
        "category_breakdown": category_breakdown,
        "category_budgets": _compute_category_budgets(conn, m_str),
        "monthly_trend": monthly_trend,
        "transactions": _fetch_transactions(conn, month=m_str),
        "daily_limit": _compute_daily_limit_status(conn),
        "quick_templates": _fetch_quick_templates(conn),
        "recurring_summary": {
            "overdue_count": recurring_info["overdue_count"],
            "due_soon_count": recurring_info["due_soon_count"],
            "monthly_commitment": recurring_info["monthly_commitment"],
            "remaining_this_month": recurring_info["remaining_this_month"],
        },
        "profile": profile,
        "debts_summary": {
            "total_credit": round(total_credit, 2),
            "total_debit": round(total_debit, 2),
        },
        "goals_summary": {
            "total_saved": round(float(goal_row["saved"] or 0), 2),
            "total_target": round(float(goal_row["target"] or 0), 2),
            "total_count": int(goal_row["total_count"] or 0),
            "completed_count": int(goal_row["completed_count"] or 0),
        }
    }


def get_dashboard_data(month_str=None):
    with db_conn() as conn:
        return _build_dashboard_data(conn, month_str)


def get_bootstrap_data(month_str=None):
    """Single-connection bootstrap to load all app state cleanly without concurrency spikes."""
    with db_conn() as conn:
        profile = _fetch_profile_with_stats(conn)
        wallets = _compute_wallets(conn)
        recurring = _compute_recurring_bills(conn)
        dashboard = _build_dashboard_data(
            conn,
            month_str=month_str,
            wallets=wallets,
            recurring_info=recurring,
            profile=profile,
        )
        return {
            "profile": profile,
            "categories": _fetch_categories(conn),
            "dashboard": dashboard,
            "transfers": _fetch_transfers(conn, limit=40),
            "debts": _fetch_debts(conn),
            "goals": _fetch_goals(conn),
            "recurring": recurring,
        }


def get_category_deep_dive(category_id, month_str=None):
    year, month_num, m_str = parse_month_str(month_str)
    prev_y, prev_m = shift_month(year, month_num, -1)
    prev_m_str = f"{prev_y:04d}-{prev_m:02d}"

    with db_conn() as conn:
        cur = conn.cursor()
        currency = _read_profile(conn)["currency"]

        if category_id == 0:
            cat = {"id": 0, "name": "Uncategorized", "icon": "📌", "color": "#64748B", "type": "expense", "monthly_budget": 0.0}
            cat_filter_sql = "t.category_id IS NULL"
            raw_filter_sql = "category_id IS NULL"
            cat_params = ()
        else:
            row = cur.execute("SELECT * FROM categories WHERE id = ?", (category_id,)).fetchone()
            if not row:
                return None
            cat = dict(row)
            cat["monthly_budget"] = round(float(cat.get("monthly_budget") or 0.0), 2)
            cat_filter_sql = "t.category_id = ?"
            raw_filter_sql = "category_id = ?"
            cat_params = (category_id,)

        tx_type = cat.get("type", "expense")

        txs = cur.execute(f"""
            SELECT t.*, w.name AS wallet_name, w.icon AS wallet_icon
            FROM transactions t
            LEFT JOIN wallets w ON t.wallet_id = w.id
            WHERE {cat_filter_sql} AND t.type = ? AND t.date LIKE ?
            ORDER BY t.date DESC, t.id DESC
        """, (*cat_params, tx_type, f"{m_str}%")).fetchall()
        tx_list = [dict(r) for r in txs]

        total_spent = round(sum(float(t["amount"] or 0) for t in tx_list), 2)
        tx_count = len(tx_list)
        avg_tx = round(total_spent / tx_count, 2) if tx_count > 0 else 0.0
        max_tx_row = max(tx_list, key=lambda x: float(x["amount"] or 0)) if tx_list else None
        max_tx = {
            "amount": round(float(max_tx_row["amount"] or 0), 2),
            "title": max_tx_row["title"],
            "date": max_tx_row["date"]
        } if max_tx_row else None

        all_month_total = float(cur.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = ? AND date LIKE ?",
            (tx_type, f"{m_str}%")
        ).fetchone()[0] or 0)
        share_pct = round((total_spent / all_month_total) * 100, 1) if all_month_total > 0 else 0.0

        prev_total = float(cur.execute(f"""
            SELECT COALESCE(SUM(amount), 0) FROM transactions
            WHERE {raw_filter_sql} AND type = ? AND date LIKE ?
        """, (*cat_params, tx_type, f"{prev_m_str}%")).fetchone()[0] or 0)
        prev_total = round(prev_total, 2)
        diff_amount = round(total_spent - prev_total, 2)
        if prev_total > 0:
            diff_pct = round(((total_spent - prev_total) / prev_total) * 100, 1)
        elif total_spent > 0:
            diff_pct = 100.0
        else:
            diff_pct = 0.0

        trend = []
        for delta in range(-5, 1):
            ty, tm = shift_month(year, month_num, delta)
            tm_str = f"{ty:04d}-{tm:02d}"
            r = cur.execute(f"""
                SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
                FROM transactions
                WHERE {raw_filter_sql} AND type = ? AND date LIKE ?
            """, (*cat_params, tx_type, f"{tm_str}%")).fetchone()
            trend.append({
                "month": tm_str,
                "label": f"{MONTH_SHORT[tm]} {str(ty)[2:]}",
                "total": round(float(r["total"] or 0), 2),
                "count": int(r["cnt"] or 0)
            })

        active_months = [t["total"] for t in trend if t["total"] > 0]
        six_month_avg = round(sum(active_months) / len(active_months), 2) if active_months else 0.0

        weekday_totals = {}
        for t in tx_list:
            try:
                wd = datetime.strptime(str(t["date"])[:10], "%Y-%m-%d").weekday()
                weekday_totals[wd] = weekday_totals.get(wd, 0.0) + float(t["amount"] or 0)
            except (ValueError, TypeError):
                pass

        if weekday_totals:
            peak_wd = max(weekday_totals, key=weekday_totals.get)
            peak_name = WEEKDAY_NAMES[peak_wd]
            if six_month_avg > 0 and total_spent > six_month_avg * 1.15:
                insight = f"Peak spending day is {peak_name}. You are {round(((total_spent - six_month_avg)/six_month_avg)*100)}% above your 6-month average ({six_month_avg:,.0f} {currency})."
            elif six_month_avg > 0 and total_spent < six_month_avg * 0.85:
                insight = f"Great control! You are {round(((six_month_avg - total_spent)/six_month_avg)*100)}% below your 6-month average ({six_month_avg:,.0f} {currency}). Peak day: {peak_name}."
            else:
                insight = f"Your highest spending day in this category is {peak_name} ({weekday_totals[peak_wd]:,.0f} {currency}), close to your 6-month avg of {six_month_avg:,.0f} {currency}."
        else:
            insight = f"No transactions recorded for {cat['name']} in {MONTH_SHORT[month_num]} {year} yet."

        budget = float(cat.get("monthly_budget") or 0.0)
        budget_info = None
        if budget > 0:
            budget_info = {
                "budget": budget,
                "remaining": round(budget - total_spent, 2),
                "percent_used": round((total_spent / budget) * 100, 1),
            }

        return {
            "category": cat,
            "month": m_str,
            "month_label": f"{MONTH_SHORT[month_num]} {year}",
            "total_spent": total_spent,
            "share_pct": share_pct,
            "tx_count": tx_count,
            "avg_tx": avg_tx,
            "max_tx": max_tx,
            "prev_total": prev_total,
            "diff_amount": diff_amount,
            "diff_pct": diff_pct,
            "six_month_avg": six_month_avg,
            "budget_info": budget_info,
            "trend": trend,
            "insight": insight,
            "transactions": tx_list,
        }


# -------------------- DAILY & MONTHLY REPORTS --------------------

def get_daily_report(date_str=None):
    target_date, d_str = parse_date_str(date_str)
    yesterday_str = (target_date - timedelta(days=1)).strftime("%Y-%m-%d")
    month_prefix = target_date.strftime("%Y-%m")
    days_in_month = calendar.monthrange(target_date.year, target_date.month)[1]

    with db_conn() as conn:
        cur = conn.cursor()
        profile = _read_profile(conn)
        cfg = _read_settings(conn)
        currency = profile["currency"]

        txs = _fetch_transactions(conn, date_str=d_str)
        total_income = round(sum(float(t["amount"] or 0) for t in txs if t["type"] == "income"), 2)
        total_expense = round(sum(float(t["amount"] or 0) for t in txs if t["type"] == "expense"), 2)
        net = round(total_income - total_expense, 2)

        expense_txs = [t for t in txs if t["type"] == "expense"]
        largest_expense = None
        if expense_txs:
            top = max(expense_txs, key=lambda x: float(x["amount"] or 0))
            largest_expense = {
                "title": top["title"],
                "amount": round(float(top["amount"] or 0), 2),
                "category_name": top.get("category_name") or "Uncategorized",
                "category_icon": top.get("category_icon") or "📌",
            }

        cat_rows = cur.execute("""
            SELECT
                COALESCE(c.id, 0) AS id,
                COALESCE(c.name, 'Uncategorized') AS name,
                COALESCE(c.icon, '📌') AS icon,
                COALESCE(c.color, '#64748B') AS color,
                COUNT(t.id) AS count,
                ROUND(COALESCE(SUM(t.amount), 0), 2) AS total
            FROM transactions t
            LEFT JOIN categories c ON t.category_id = c.id
            WHERE t.type = 'expense' AND t.date = ?
            GROUP BY COALESCE(c.id, 0)
            ORDER BY total DESC
        """, (d_str,)).fetchall()

        category_breakdown = []
        for r in cat_rows:
            item = dict(r)
            item["percentage"] = round((float(item["total"] or 0) / total_expense) * 100, 1) if total_expense > 0 else 0.0
            category_breakdown.append(item)

        spent_yesterday = float(cur.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'expense' AND date = ?",
            (yesterday_str,)
        ).fetchone()[0] or 0)

        if cfg["daily_limit_mode"] == "auto":
            spent_before = float(cur.execute(
                "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'expense' AND date LIKE ? AND date < ?",
                (f"{month_prefix}%", d_str)
            ).fetchone()[0] or 0)
            rem_days = max(1, days_in_month - target_date.day + 1)
            day_limit = round(max(0.0, cfg["monthly_budget"] - spent_before) / rem_days, 2)
        else:
            day_limit = round(cfg["daily_limit_amount"], 2)
            if cfg["daily_rollover"]:
                has_prior = cur.execute(
                    "SELECT COUNT(*) FROM transactions WHERE type = 'expense' AND date < ?",
                    (d_str,)
                ).fetchone()[0] > 0
                if has_prior:
                    day_limit = round(day_limit + max(0.0, day_limit - spent_yesterday), 2)

        limit_remaining = round(day_limit - total_expense, 2)
        limit_pct = round((total_expense / day_limit) * 100, 1) if day_limit > 0 else (100.0 if total_expense > 0 else 0.0)
        if day_limit <= 0:
            limit_status = "neutral"
        elif total_expense > day_limit:
            limit_status = "over"
        elif total_expense >= day_limit * 0.8:
            limit_status = "near"
        else:
            limit_status = "under"

        month_exp_total = float(cur.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'expense' AND date LIKE ?",
            (f"{month_prefix}%",)
        ).fetchone()[0] or 0)
        now = cairo_now()
        elapsed = max(1, now.day) if (target_date.year == now.year and target_date.month == now.month) else days_in_month
        month_daily_avg = round(month_exp_total / elapsed, 2)

        goal_contribs = cur.execute("""
            SELECT gc.*, sg.name AS goal_name, sg.icon AS goal_icon
            FROM goal_contributions gc
            JOIN savings_goals sg ON gc.goal_id = sg.id
            WHERE gc.date = ?
            ORDER BY gc.id DESC
        """, (d_str,)).fetchall()
        goal_contribs_list = [dict(r) for r in goal_contribs]
        total_saved_today = round(sum(float(c["amount"] or 0) for c in goal_contribs_list if float(c["amount"] or 0) > 0), 2)

        debts_due = cur.execute(
            "SELECT * FROM debts WHERE is_paid = 0 AND due_date = ? ORDER BY id DESC",
            (d_str,)
        ).fetchall()
        debts_due_list = []
        for r in debts_due:
            item = dict(r)
            item["direction"] = _normalize_direction(item.get("direction"))
            item["remaining_amount"] = max(0.0, round(float(item["amount"] or 0) - float(item.get("paid_amount") or 0.0), 2))
            debts_due_list.append(item)

        if total_expense == 0 and total_income == 0:
            insight = f"No spending recorded on {WEEKDAY_NAMES[target_date.weekday()]}. A clean zero-spend day!"
        elif limit_status == "over":
            insight = f"Spent {abs(limit_remaining):,.0f} {currency} above your daily limit ({day_limit:,.0f} {currency}). Top category: {category_breakdown[0]['name']}." if category_breakdown else f"Spent {abs(limit_remaining):,.0f} {currency} above your daily limit."
        elif limit_status == "near":
            insight = f"Close to your daily cap ({limit_pct}% used). Remaining room: {limit_remaining:,.0f} {currency}."
        else:
            insight = f"Well within your daily limit ({limit_pct}% used) — saved {limit_remaining:,.0f} {currency} from today's cap."

        date_label = f"{WEEKDAY_NAMES[target_date.weekday()]}, {MONTH_SHORT[target_date.month]} {target_date.day}, {target_date.year}"
        share_text = (
            f"📊 Daily Finance Report ({date_label})\n"
            f"💵 Income: {total_income:,.2f} {currency}\n"
            f"💸 Expenses: {total_expense:,.2f} {currency}\n"
            f"📈 Net: {net:,.2f} {currency}\n"
            f"🎯 Daily Cap: {limit_pct}% used ({day_limit:,.0f} {currency})\n"
            f"✨ {insight}"
        )

        return {
            "report_type": "daily",
            "date": d_str,
            "date_label": date_label,
            "generated_at": cairo_now().strftime("%Y-%m-%d %H:%M"),
            "profile": profile,
            "summary": {
                "total_income": total_income,
                "total_expense": total_expense,
                "net": net,
                "tx_count": len(txs),
                "yesterday_expense": round(spent_yesterday, 2),
                "month_daily_avg": month_daily_avg,
                "total_saved_today": total_saved_today,
            },
            "daily_limit": {
                "limit": day_limit,
                "spent": total_expense,
                "remaining": limit_remaining,
                "percent_used": limit_pct,
                "status": limit_status,
            },
            "wallets_snapshot": _compute_wallets(conn),
            "largest_expense": largest_expense,
            "category_breakdown": category_breakdown,
            "goal_contributions": goal_contribs_list,
            "debts_due": debts_due_list,
            "transactions": txs,
            "insight": insight,
            "share_text": share_text,
        }


def get_monthly_report(month_str=None):
    year, month_num, m_str = parse_month_str(month_str)
    prev_y, prev_m = shift_month(year, month_num, -1)
    prev_m_str = f"{prev_y:04d}-{prev_m:02d}"
    days_in_month = calendar.monthrange(year, month_num)[1]
    now = cairo_now()
    elapsed_days = max(1, now.day) if (year == now.year and month_num == now.month) else days_in_month

    with db_conn() as conn:
        cur = conn.cursor()
        profile = _read_profile(conn)
        cfg = _read_settings(conn)
        currency = profile["currency"]

        totals = cur.execute("""
            SELECT
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
                COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense,
                COUNT(*) AS tx_count
            FROM transactions
            WHERE date LIKE ?
        """, (f"{m_str}%",)).fetchone()

        total_income = round(float(totals["income"] or 0), 2)
        total_expense = round(float(totals["expense"] or 0), 2)
        net_balance = round(total_income - total_expense, 2)
        tx_count = int(totals["tx_count"] or 0)
        savings_rate = round(((total_income - total_expense) / total_income) * 100, 1) if total_income > 0 else 0.0
        daily_avg = round(total_expense / elapsed_days, 2)

        prev_totals = cur.execute("""
            SELECT
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
                COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
            FROM transactions
            WHERE date LIKE ?
        """, (f"{prev_m_str}%",)).fetchone()
        prev_income = round(float(prev_totals["income"] or 0), 2)
        prev_expense = round(float(prev_totals["expense"] or 0), 2)

        def pct_change(curr, prev):
            if prev > 0:
                return round(((curr - prev) / prev) * 100, 1)
            return 100.0 if curr > 0 else 0.0

        prev_cat_rows = cur.execute("""
            SELECT COALESCE(category_id, 0) AS cid, COALESCE(SUM(amount), 0) AS total
            FROM transactions
            WHERE type = 'expense' AND date LIKE ?
            GROUP BY COALESCE(category_id, 0)
        """, (f"{prev_m_str}%",)).fetchall()
        prev_cat_map = {int(r["cid"]): float(r["total"] or 0) for r in prev_cat_rows}

        cat_rows = cur.execute("""
            SELECT
                COALESCE(c.id, 0) AS id,
                COALESCE(c.name, 'Uncategorized') AS name,
                COALESCE(c.icon, '📌') AS icon,
                COALESCE(c.color, '#64748B') AS color,
                COALESCE(c.monthly_budget, 0) AS monthly_budget,
                COUNT(t.id) AS count,
                ROUND(COALESCE(SUM(t.amount), 0), 2) AS total
            FROM transactions t
            LEFT JOIN categories c ON t.category_id = c.id
            WHERE t.type = 'expense' AND t.date LIKE ?
            GROUP BY COALESCE(c.id, 0)
            ORDER BY total DESC
        """, (f"{m_str}%",)).fetchall()

        category_breakdown = []
        for r in cat_rows:
            item = dict(r)
            prev_val = prev_cat_map.get(int(item["id"]), 0.0)
            tot_val = float(item["total"] or 0)
            item["percentage"] = round((tot_val / total_expense) * 100, 1) if total_expense > 0 else 0.0
            item["prev_total"] = round(prev_val, 2)
            item["change_pct"] = pct_change(tot_val, prev_val)
            category_breakdown.append(item)

        day_rows = cur.execute("""
            SELECT date, COALESCE(SUM(amount), 0) AS total
            FROM transactions
            WHERE type = 'expense' AND date LIKE ?
            GROUP BY date
            ORDER BY date ASC
        """, (f"{m_str}%",)).fetchall()
        day_map = {r["date"]: round(float(r["total"] or 0), 2) for r in day_rows}

        highest_spend_day = None
        if day_map:
            peak_d = max(day_map, key=day_map.get)
            highest_spend_day = {"date": peak_d, "total": day_map[peak_d]}

        ref_daily_cap = cfg["daily_limit_amount"] if cfg["daily_limit_mode"] == "manual" else round(cfg["monthly_budget"] / days_in_month, 2)
        zero_spend_days = 0
        within_limit_days = 0
        weeks = [0.0, 0.0, 0.0, 0.0, 0.0]

        for d_num in range(1, days_in_month + 1):
            d_str = f"{m_str}-{d_num:02d}"
            amt = day_map.get(d_str, 0.0)
            w_idx = min(4, (d_num - 1) // 7)
            weeks[w_idx] += amt
            if d_num <= elapsed_days:
                if amt == 0:
                    zero_spend_days += 1
                if ref_daily_cap > 0 and amt <= ref_daily_cap:
                    within_limit_days += 1

        weekly_breakdown = [
            {"label": "Week 1 (1-7)", "total": round(weeks[0], 2)},
            {"label": "Week 2 (8-14)", "total": round(weeks[1], 2)},
            {"label": "Week 3 (15-21)", "total": round(weeks[2], 2)},
            {"label": "Week 4 (22-28)", "total": round(weeks[3], 2)},
        ]
        if days_in_month > 28:
            weekly_breakdown.append({"label": f"Week 5 (29-{days_in_month})", "total": round(weeks[4], 2)})

        top_expenses_rows = cur.execute("""
            SELECT t.id, t.title, t.amount, t.date,
                   COALESCE(c.name, 'Uncategorized') AS category_name,
                   COALESCE(c.icon, '📌') AS category_icon
            FROM transactions t
            LEFT JOIN categories c ON t.category_id = c.id
            WHERE t.type = 'expense' AND t.date LIKE ?
            ORDER BY t.amount DESC
            LIMIT 5
        """, (f"{m_str}%",)).fetchall()
        top_expenses = [dict(r) for r in top_expenses_rows]

        month_saved_goals = float(cur.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM goal_contributions WHERE amount > 0 AND date LIKE ?",
            (f"{m_str}%",)
        ).fetchone()[0] or 0)
        goal_totals = cur.execute("""
            SELECT
                COALESCE(SUM(current_amount), 0) AS saved,
                COALESCE(SUM(target_amount), 0) AS target,
                COUNT(*) AS total_count,
                COALESCE(SUM(CASE WHEN current_amount >= target_amount AND target_amount > 0 THEN 1 ELSE 0 END), 0) AS completed_count
            FROM savings_goals
        """).fetchone()

        debt_rows = cur.execute("SELECT direction, amount, paid_amount, is_paid FROM debts").fetchall()
        unpaid_credit = 0.0
        unpaid_debit = 0.0
        settled_count = 0
        for d in debt_rows:
            if d["is_paid"]:
                settled_count += 1
            else:
                rem = max(0.0, float(d["amount"] or 0.0) - float(d["paid_amount"] or 0.0))
                if _normalize_direction(d["direction"]) == "credit":
                    unpaid_credit += rem
                else:
                    unpaid_debit += rem

        budget_summary = _compute_category_budgets(conn, m_str)
        wallets_snapshot = _compute_wallets(conn)

        insights = []
        exp_change = pct_change(total_expense, prev_expense)
        if prev_expense > 0:
            if exp_change > 5:
                insights.append(f"Spending increased by {exp_change}% compared to {MONTH_SHORT[prev_m]} ({prev_expense:,.0f} {currency}).")
            elif exp_change < -5:
                insights.append(f"Great work! Spending dropped by {abs(exp_change)}% compared to {MONTH_SHORT[prev_m]} ({prev_expense:,.0f} {currency}).")
            else:
                insights.append(f"Spending is steady compared to {MONTH_SHORT[prev_m]} ({prev_expense:,.0f} {currency}).")

        if category_breakdown:
            top_c = category_breakdown[0]
            insights.append(f"Top expense category is {top_c['icon']} {top_c['name']} at {top_c['total']:,.0f} {currency} ({top_c['percentage']}% of total).")

        if budget_summary["exceeded_count"] > 0:
            insights.append(f"{budget_summary['exceeded_count']} category budget(s) exceeded this month.")

        if ref_daily_cap > 0:
            disc_pct = round((within_limit_days / elapsed_days) * 100)
            insights.append(f"Daily cap discipline: stayed within your {ref_daily_cap:,.0f} {currency}/day limit on {within_limit_days} of {elapsed_days} days ({disc_pct}%).")

        if total_income > 0:
            if savings_rate >= 20:
                insights.append(f"Healthy savings rate of {savings_rate}% ({net_balance:,.0f} {currency} net positive).")
            elif savings_rate < 0:
                insights.append(f"Expenses exceeded income by {abs(net_balance):,.0f} {currency} this month.")

        month_label = f"{MONTH_FULL[month_num]} {year}"
        share_text = (
            f"📊 Monthly Finance Report ({month_label})\n"
            f"💵 Income: {total_income:,.2f} {currency}\n"
            f"💸 Expenses: {total_expense:,.2f} {currency}\n"
            f"📈 Net Balance: {net_balance:,.2f} {currency} ({savings_rate}% saved)\n"
            f"📅 Daily Avg: {daily_avg:,.2f} {currency}/day"
        )

        return {
            "report_type": "monthly",
            "month": m_str,
            "month_label": month_label,
            "prev_month_label": f"{MONTH_SHORT[prev_m]} {prev_y}",
            "generated_at": cairo_now().strftime("%Y-%m-%d %H:%M"),
            "profile": profile,
            "summary": {
                "total_income": total_income,
                "total_expense": total_expense,
                "net_balance": net_balance,
                "savings_rate": savings_rate,
                "daily_avg": daily_avg,
                "tx_count": tx_count,
                "elapsed_days": elapsed_days,
                "days_in_month": days_in_month,
                "prev_income": prev_income,
                "prev_expense": prev_expense,
                "income_change_pct": pct_change(total_income, prev_income),
                "expense_change_pct": exp_change,
                "zero_spend_days": zero_spend_days,
                "within_limit_days": within_limit_days,
                "highest_spend_day": highest_spend_day,
            },
            "wallets_snapshot": wallets_snapshot,
            "budget_summary": budget_summary,
            "category_breakdown": category_breakdown,
            "weekly_breakdown": weekly_breakdown,
            "top_expenses": top_expenses,
            "goals_summary": {
                "contributed_this_month": round(month_saved_goals, 2),
                "total_saved": round(float(goal_totals["saved"] or 0), 2),
                "total_target": round(float(goal_totals["target"] or 0), 2),
                "total_count": int(goal_totals["total_count"] or 0),
                "completed_count": int(goal_totals["completed_count"] or 0),
            },
            "debts_summary": {
                "unpaid_credit": round(unpaid_credit, 2),
                "unpaid_debit": round(unpaid_debit, 2),
                "net_position": round(unpaid_credit - unpaid_debit, 2),
                "settled_count": settled_count,
            },
            "insights": insights,
            "share_text": share_text,
            "transactions": _fetch_transactions(conn, month=m_str),
        }


# -------------------- SAVINGS GOALS --------------------

def _fetch_goals(conn):
    today = cairo_now().date()
    goals_rows = conn.execute("SELECT * FROM savings_goals ORDER BY id DESC").fetchall()
    result = []

    for row in goals_rows:
        g = dict(row)
        target = float(g["target_amount"] or 0)
        current = float(g["current_amount"] or 0)
        remaining = max(0.0, round(target - current, 2))
        percent = min(100.0, round((current / target) * 100, 1)) if target > 0 else 0.0
        is_completed = target > 0 and current >= target

        days_left = None
        daily_needed = None
        monthly_needed = None
        is_overdue = False

        if g.get("deadline"):
            try:
                dl_date = datetime.strptime(str(g["deadline"])[:10], "%Y-%m-%d").date()
                days_left = (dl_date - today).days
                if not is_completed:
                    if days_left < 0:
                        is_overdue = True
                        daily_needed = remaining
                        monthly_needed = remaining
                    else:
                        eff_days = max(1, days_left)
                        daily_needed = round(remaining / eff_days, 2)
                        monthly_needed = round(min(remaining, daily_needed * 30), 2)
            except (ValueError, TypeError):
                pass

        contribs = conn.execute("""
            SELECT * FROM goal_contributions
            WHERE goal_id = ?
            ORDER BY date DESC, id DESC
            LIMIT 8
        """, (g["id"],)).fetchall()

        g.update({
            "target_amount": round(target, 2),
            "current_amount": round(current, 2),
            "remaining": remaining,
            "percent": percent,
            "is_completed": is_completed,
            "days_left": days_left,
            "daily_needed": daily_needed,
            "monthly_needed": monthly_needed,
            "is_overdue": is_overdue,
            "contributions": [dict(c) for c in contribs],
        })
        result.append(g)

    return result


def get_goals():
    with db_conn() as conn:
        return _fetch_goals(conn)


def add_goal(name, target_amount, current_amount=0.0, deadline=None, icon="🎯", color="#10B981"):
    with db_conn() as conn:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO savings_goals (name, target_amount, current_amount, deadline, icon, color)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (
            name.strip(),
            max(1.0, float(target_amount)),
            max(0.0, float(current_amount or 0)),
            deadline.strip() if deadline else None,
            (icon or "🎯").strip(),
            (color or "#10B981").strip()
        ))
        goal_id = cur.lastrowid
        if float(current_amount or 0) > 0:
            cur.execute(
                "INSERT INTO goal_contributions (goal_id, amount, note, date) VALUES (?, ?, ?, ?)",
                (goal_id, float(current_amount), "Initial deposit", cairo_now().strftime("%Y-%m-%d"))
            )
        return goal_id


def update_goal(goal_id, name, target_amount, deadline=None, icon="🎯", color="#10B981"):
    with db_conn() as conn:
        conn.execute("""
            UPDATE savings_goals
            SET name = ?, target_amount = ?, deadline = ?, icon = ?, color = ?
            WHERE id = ?
        """, (
            name.strip(),
            max(1.0, float(target_amount)),
            deadline.strip() if deadline else None,
            (icon or "🎯").strip(),
            (color or "#10B981").strip(),
            goal_id
        ))


def contribute_goal(goal_id, amount, note="", record_as_expense=False, wallet_id=None, link_to_wallet=None, allow_overdraft=False):
    should_link = bool(record_as_expense if link_to_wallet is None else link_to_wallet)

    with db_conn() as conn:
        cur = conn.cursor()
        goal = cur.execute("SELECT * FROM savings_goals WHERE id = ?", (goal_id,)).fetchone()
        if not goal:
            return None

        delta = round(float(amount), 2)
        if delta == 0:
            raise ValueError("Amount cannot be zero")

        current_amt = round(float(goal["current_amount"] or 0.0), 2)
        if delta < 0 and abs(delta) > current_amt + 0.009:
            raise ValueError(
                f"Cannot withdraw {abs(delta):,.2f}; this goal only has {current_amt:,.2f} saved"
            )

        wid = wallet_id if wallet_id is not None else _get_default_wallet_id(conn)
        if should_link and delta > 0:
            _check_wallet_overdraft(conn, wid, delta, allow_overdraft=allow_overdraft)

        new_amount = max(0.0, round(current_amt + delta, 2))
        today_str = cairo_now().strftime("%Y-%m-%d")

        cur.execute("UPDATE savings_goals SET current_amount = ? WHERE id = ?", (new_amount, goal_id))
        cur.execute(
            "INSERT INTO goal_contributions (goal_id, amount, note, date) VALUES (?, ?, ?, ?)",
            (goal_id, delta, (note or "").strip(), today_str)
        )

        if should_link:
            if delta > 0:
                cat_name, cat_type = "Savings", "expense"
                tx_title = f"Goal: {goal['name']}"
            else:
                cat_name, cat_type = "Savings Return", "income"
                tx_title = f"Goal Withdrawal: {goal['name']}"

            if note and note.strip():
                tx_title += f" ({note.strip()})"

            sav_cat = cur.execute(
                "SELECT id FROM categories WHERE LOWER(name) = ? LIMIT 1",
                (cat_name.lower(),)
            ).fetchone()
            if not sav_cat:
                cur.execute(
                    "INSERT OR IGNORE INTO categories (name, icon, color, type, monthly_budget) VALUES (?, '🏦', '#10B981', ?, 0)",
                    (cat_name, cat_type)
                )
                sav_cat = cur.execute(
                    "SELECT id FROM categories WHERE LOWER(name) = ? LIMIT 1",
                    (cat_name.lower(),)
                ).fetchone()
            sav_cat_id = sav_cat["id"] if sav_cat else None

            cur.execute(
                "INSERT INTO transactions (title, amount, type, category_id, wallet_id, date) VALUES (?, ?, ?, ?, ?, ?)",
                (tx_title, abs(delta), cat_type, sav_cat_id, wid, today_str)
            )

        return new_amount


def delete_goal(goal_id):
    with db_conn() as conn:
        conn.execute("DELETE FROM savings_goals WHERE id = ?", (goal_id,))


# -------------------- DEBTS & PARTIAL PAYMENTS --------------------

def _fetch_debts(conn):
    rows = conn.execute("SELECT * FROM debts ORDER BY is_paid ASC, id DESC").fetchall()
    pay_rows = conn.execute("""
        SELECT dp.*, w.name AS wallet_name, w.icon AS wallet_icon
        FROM debt_payments dp
        LEFT JOIN wallets w ON dp.wallet_id = w.id
        ORDER BY dp.date DESC, dp.id DESC
    """).fetchall()

    payments_map = {}
    for p in pay_rows:
        did = int(p["debt_id"])
        payments_map.setdefault(did, []).append(dict(p))

    debts = []
    for r in rows:
        item = dict(r)
        total = round(float(item["amount"] or 0), 2)
        paid = round(float(item.get("paid_amount") or 0.0), 2)
        is_paid = bool(item.get("is_paid", 0))
        if is_paid and paid < total:
            paid = total
        remaining = max(0.0, round(total - paid, 2))
        pct_paid = min(100.0, round((paid / total) * 100, 1)) if total > 0 else 0.0

        item.update({
            "direction": _normalize_direction(item.get("direction")),
            "amount": total,
            "paid_amount": paid,
            "remaining_amount": remaining,
            "percent_paid": pct_paid,
            "is_paid": is_paid,
            "note": item.get("note") or "",
            "payments": payments_map.get(int(item["id"]), []),
        })
        debts.append(item)
    return debts


def get_debts():
    with db_conn() as conn:
        return _fetch_debts(conn)


def add_debt(title, amount, direction="debit", due_date=None, note=""):
    with db_conn() as conn:
        cur = conn.cursor()
        cur.execute(
            "INSERT INTO debts (title, amount, paid_amount, direction, due_date, note, is_paid) VALUES (?, ?, 0, ?, ?, ?, 0)",
            (title.strip(), round(float(amount), 2), _normalize_direction(direction), due_date or None, (note or "").strip())
        )
        return cur.lastrowid


def update_debt(debt_id, title, amount, direction="debit", due_date=None, note=""):
    with db_conn() as conn:
        cur = conn.cursor()
        row = cur.execute("SELECT paid_amount FROM debts WHERE id = ?", (debt_id,)).fetchone()
        if not row:
            return
        new_total = round(float(amount), 2)
        paid = round(min(new_total, float(row["paid_amount"] or 0.0)), 2)
        is_paid = 1 if (new_total > 0 and paid >= new_total - 0.01) else 0
        cur.execute(
            """
            UPDATE debts
            SET title = ?, amount = ?, paid_amount = ?, direction = ?, due_date = ?, note = ?, is_paid = ?
            WHERE id = ?
            """,
            (title.strip(), new_total, paid, _normalize_direction(direction), due_date or None, (note or "").strip(), is_paid, debt_id)
        )


def record_debt_payment(debt_id, amount, wallet_id=None, note="", date_str=None, link_to_balance=True, allow_overdraft=False):
    _, clean_date = parse_date_str(date_str)
    pay_amt = round(float(amount), 2)
    if pay_amt <= 0:
        raise ValueError("Payment amount must be positive")

    with db_conn() as conn:
        cur = conn.cursor()
        debt = cur.execute("SELECT * FROM debts WHERE id = ?", (debt_id,)).fetchone()
        if not debt:
            return None

        total = round(float(debt["amount"] or 0), 2)
        current_paid = round(float(debt["paid_amount"] or 0.0), 2)
        remaining = max(0.0, round(total - current_paid, 2))
        if remaining <= 0.01:
            raise ValueError("This debt is already fully settled")
        if pay_amt > remaining + 0.01:
            raise ValueError(f"Payment exceeds remaining amount ({remaining:,.2f})")

        pay_amt = min(pay_amt, remaining)
        direction = _normalize_direction(debt["direction"])
        wid = wallet_id if wallet_id is not None else _get_default_wallet_id(conn)

        if link_to_balance and direction == "debit":
            _check_wallet_overdraft(conn, wid, pay_amt, allow_overdraft=allow_overdraft)

        new_paid = round(current_paid + pay_amt, 2)
        is_settled = 1 if new_paid >= total - 0.01 else 0
        if is_settled:
            new_paid = total

        linked_tx_id = None
        if link_to_balance:
            if direction == "credit":
                tx_type = "income"
                cat_name, cat_icon, cat_color = "Debt Collection", "🤝", "#10B981"
                tx_title = f"Collected from: {debt['title']}"
            else:
                tx_type = "expense"
                cat_name, cat_icon, cat_color = "Debt Payment", "🤝", "#F43F5E"
                tx_title = f"Paid debt: {debt['title']}"

            if note and note.strip():
                tx_title += f" ({note.strip()})"

            cat_row = cur.execute(
                "SELECT id FROM categories WHERE LOWER(name) = ? LIMIT 1",
                (cat_name.lower(),)
            ).fetchone()
            if not cat_row:
                cur.execute(
                    "INSERT OR IGNORE INTO categories (name, icon, color, type, monthly_budget) VALUES (?, ?, ?, ?, 0)",
                    (cat_name, cat_icon, cat_color, tx_type)
                )
                cat_row = cur.execute(
                    "SELECT id FROM categories WHERE LOWER(name) = ? LIMIT 1",
                    (cat_name.lower(),)
                ).fetchone()
            cat_id = cat_row["id"] if cat_row else None

            cur.execute(
                "INSERT INTO transactions (title, amount, type, category_id, wallet_id, date) VALUES (?, ?, ?, ?, ?, ?)",
                (tx_title, pay_amt, tx_type, cat_id, wid, clean_date)
            )
            linked_tx_id = cur.lastrowid

        cur.execute(
            """
            INSERT INTO debt_payments (debt_id, amount, wallet_id, note, date, linked_tx_id)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (debt_id, pay_amt, wid, (note or "").strip(), clean_date, linked_tx_id)
        )
        cur.execute(
            "UPDATE debts SET paid_amount = ?, is_paid = ? WHERE id = ?",
            (new_paid, is_settled, debt_id)
        )

        return {
            "debt_id": debt_id,
            "paid_amount": new_paid,
            "remaining_amount": max(0.0, round(total - new_paid, 2)),
            "is_paid": bool(is_settled),
            "linked_tx_id": linked_tx_id,
        }


def delete_debt_payment(payment_id, delete_linked_tx=False):
    with db_conn() as conn:
        cur = conn.cursor()
        pay = cur.execute("SELECT * FROM debt_payments WHERE id = ?", (payment_id,)).fetchone()
        if not pay:
            return False

        debt = cur.execute("SELECT * FROM debts WHERE id = ?", (pay["debt_id"],)).fetchone()
        if delete_linked_tx and pay["linked_tx_id"]:
            cur.execute("DELETE FROM transactions WHERE id = ?", (pay["linked_tx_id"],))

        cur.execute("DELETE FROM debt_payments WHERE id = ?", (payment_id,))

        if debt:
            new_paid = max(0.0, round(float(debt["paid_amount"] or 0.0) - float(pay["amount"] or 0), 2))
            is_settled = 1 if new_paid >= float(debt["amount"] or 0) - 0.01 else 0
            cur.execute("UPDATE debts SET paid_amount = ?, is_paid = ? WHERE id = ?", (new_paid, is_settled, debt["id"]))
        return True


def toggle_debt_paid(debt_id):
    with db_conn() as conn:
        cur = conn.cursor()
        row = cur.execute("SELECT amount, is_paid FROM debts WHERE id = ?", (debt_id,)).fetchone()
        if row:
            if row["is_paid"]:
                recorded = float(
                    cur.execute(
                        "SELECT COALESCE(SUM(amount), 0) FROM debt_payments WHERE debt_id = ?",
                        (debt_id,)
                    ).fetchone()[0] or 0
                )
                total = float(row["amount"] or 0)
                restored_paid = round(recorded, 2) if recorded < total - 0.01 else 0.0
                cur.execute("UPDATE debts SET is_paid = 0, paid_amount = ? WHERE id = ?", (restored_paid, debt_id))
            else:
                cur.execute("UPDATE debts SET is_paid = 1, paid_amount = ? WHERE id = ?", (round(float(row["amount"] or 0), 2), debt_id))


def delete_debt(debt_id):
    with db_conn() as conn:
        conn.execute("DELETE FROM debts WHERE id = ?", (debt_id,))