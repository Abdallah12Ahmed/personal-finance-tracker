import csv
import io
import os
import sqlite3
import tempfile
from datetime import timedelta
from functools import wraps
from flask import (
    Flask,
    Response,
    jsonify,
    render_template,
    request,
    send_file,
    send_from_directory,
    session,
)
from werkzeug.exceptions import HTTPException
import database as db

app = Flask(__name__)
app.secret_key = os.environ.get("SECRET_KEY", "exp-tracker-super-secret-key-2026-x9z7")
app.permanent_session_lifetime = timedelta(days=30)
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"

if hasattr(app, "json"):
    app.json.ensure_ascii = False

db.init_db()


def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get("authenticated"):
            return jsonify({"error": "Unauthorized"}), 401
        return fn(*args, **kwargs)
    return wrapper


def _clean_optional_int(raw_val):
    if raw_val in (None, "", 0, "0"):
        return None
    return int(raw_val)


def _clean_bool(raw_val, default=False):
    if raw_val is None:
        return default
    if isinstance(raw_val, bool):
        return raw_val
    return str(raw_val).strip().lower() in ("1", "true", "yes", "on")


def _clean_float(raw_val, default=0.0):
    if raw_val in (None, ""):
        return float(default)
    return float(raw_val)


def _is_https_request():
    if request.is_secure:
        return True
    proto = request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower()
    return proto == "https"


@app.after_request
def apply_security_and_cache_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "geolocation=(), microphone=(), camera=()")

    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"

    # Enforce Secure cookie attribute automatically over HTTPS (PythonAnywhere / Cloudflare)
    if _is_https_request() and "Set-Cookie" in response.headers:
        cookies = response.headers.getlist("Set-Cookie")
        del response.headers["Set-Cookie"]
        for c in cookies:
            if "; secure" not in c.lower():
                c = f"{c}; Secure"
            response.headers.add("Set-Cookie", c)

    return response


@app.errorhandler(Exception)
def handle_unexpected_error(err):
    if isinstance(err, HTTPException):
        if request.path.startswith("/api/"):
            return jsonify({"error": err.description or err.name}), err.code
        return err
    app.logger.exception("Unhandled error on %s", request.path)
    if request.path.startswith("/api/"):
        return jsonify({"error": f"{type(err).__name__}: {str(err)}"}), 500
    raise err


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/sw.js")
def service_worker():
    resp = send_from_directory(app.static_folder, "sw.js", mimetype="application/javascript")
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


# -------------------- AUTH --------------------

@app.route("/api/auth/status", methods=["GET"])
def auth_status():
    meta = db.get_auth_meta()
    return jsonify({
        "authenticated": bool(session.get("authenticated")),
        "user_name": meta["user_name"],
        "user_avatar": meta["user_avatar"],
        "pin_length": meta["pin_length"],
        "lock_on_close": meta["lock_on_close"],
        "auto_lock_minutes": meta["auto_lock_minutes"],
        "lockout_retry_after": meta["lockout_retry_after"],
    })


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    data = request.get_json(silent=True) or {}
    pin = str(data.get("pin", "")).strip()
    ok, info = db.verify_pin_with_lockout(pin)
    if ok:
        profile = db.get_profile()
        session.permanent = not profile.get("lock_on_close", True)
        session["authenticated"] = True
        return jsonify({"ok": True, "profile": profile})

    status_code = 429 if info.get("locked") else 401
    resp = jsonify({
        "error": info.get("error", "Invalid PIN"),
        "locked": bool(info.get("locked")),
        "retry_after": int(info.get("retry_after", 0)),
        "attempts_remaining": int(info.get("attempts_remaining", 0)),
    })
    if info.get("retry_after", 0) > 0:
        resp.headers["Retry-After"] = str(int(info["retry_after"]))
    return resp, status_code


@app.route("/api/auth/logout", methods=["POST"])
def auth_logout():
    session.clear()
    return jsonify({"ok": True})


# -------------------- BOOTSTRAP (SINGLE-REQUEST LOAD) --------------------

@app.route("/api/bootstrap", methods=["GET"])
@login_required
def api_bootstrap():
    month = request.args.get("month")
    return jsonify(db.get_bootstrap_data(month))


# -------------------- PROFILE & SECURITY --------------------

@app.route("/api/profile", methods=["GET"])
@login_required
def api_get_profile():
    return jsonify(db.get_profile())


@app.route("/api/profile", methods=["PUT"])
@login_required
def api_update_profile():
    data = request.get_json(silent=True) or {}
    try:
        updated = db.update_profile(data)
        if "lock_on_close" in data:
            session.permanent = not updated.get("lock_on_close", True)
        return jsonify({"ok": True, "profile": updated})
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/profile/pin", methods=["PUT"])
@login_required
def api_change_pin():
    data = request.get_json(silent=True) or {}
    current_pin = str(data.get("current_pin", "")).strip()
    new_pin = str(data.get("new_pin", "")).strip()
    ok, msg = db.change_pin(current_pin, new_pin)
    if not ok:
        return jsonify({"error": msg}), 400
    return jsonify({"ok": True, "message": msg, "pin_length": len(new_pin)})


# -------------------- DASHBOARD & ANALYTICS --------------------

@app.route("/api/dashboard", methods=["GET"])
@login_required
def api_dashboard():
    month = request.args.get("month")
    return jsonify(db.get_dashboard_data(month))


@app.route("/api/analytics/category/<int:cat_id>", methods=["GET"])
@login_required
def api_category_deep_dive(cat_id):
    month = request.args.get("month")
    data = db.get_category_deep_dive(cat_id, month)
    if not data:
        return jsonify({"error": "Category not found"}), 404
    return jsonify(data)


# -------------------- REPORTS (DAILY & MONTHLY) --------------------

@app.route("/api/reports/daily", methods=["GET"])
@login_required
def api_daily_report():
    date_str = request.args.get("date")
    return jsonify(db.get_daily_report(date_str))


@app.route("/api/reports/monthly", methods=["GET"])
@login_required
def api_monthly_report():
    month_str = request.args.get("month")
    return jsonify(db.get_monthly_report(month_str))


# -------------------- EXPORT & SANITIZED BACKUP --------------------

@app.route("/api/export/csv", methods=["GET"])
@login_required
def api_export_csv():
    month = request.args.get("month")
    date_str = request.args.get("date")
    wallet_id = request.args.get("wallet_id", type=int)
    txs = db.get_transactions(month=month, date_str=date_str, wallet_id=wallet_id)
    profile = db.get_profile()
    currency = profile.get("currency", "EGP")

    output = io.StringIO()
    output.write("\ufeff")  # UTF-8 BOM for proper Arabic display in Excel
    writer = csv.writer(output)
    writer.writerow(["Date", "Type", "Title", "Category", "Wallet", f"Amount ({currency})"])
    for tx in txs:
        writer.writerow([
            tx.get("date", ""),
            tx.get("type", ""),
            tx.get("title", ""),
            tx.get("category_name") or "Uncategorized",
            tx.get("wallet_name") or "Default",
            tx.get("amount", 0),
        ])

    suffix = date_str or month or "all"
    filename = f"transactions_{suffix}.csv"
    return Response(
        output.getvalue(),
        mimetype="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.route("/api/export/backup", methods=["GET"])
@login_required
def api_export_backup():
    if not os.path.exists(db.DB_NAME):
        return jsonify({"error": "Database file not found"}), 404

    fd, tmp_path = tempfile.mkstemp(prefix="sf_backup_", suffix=".db")
    os.close(fd)
    try:
        db.create_sanitized_backup(tmp_path)
        with open(tmp_path, "rb") as f:
            payload = io.BytesIO(f.read())
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass

    payload.seek(0)
    stamp = db.cairo_now().strftime("%Y-%m-%d")
    return send_file(
        payload,
        as_attachment=True,
        download_name=f"expenses_backup_{stamp}.db",
        mimetype="application/octet-stream",
    )


# -------------------- SETTINGS / DAILY LIMIT --------------------

@app.route("/api/settings", methods=["GET"])
@login_required
def api_get_settings():
    return jsonify({
        "settings": db.get_settings(),
        "daily_limit": db.get_daily_limit_status(),
    })


@app.route("/api/settings", methods=["PUT"])
@login_required
def api_update_settings():
    data = request.get_json(silent=True) or {}
    try:
        settings = db.update_settings(data)
        return jsonify({
            "settings": settings,
            "daily_limit": db.get_daily_limit_status(),
        })
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


# -------------------- WALLETS & TRANSFERS --------------------

@app.route("/api/wallets", methods=["GET"])
@login_required
def api_get_wallets():
    return jsonify(db.get_wallets())


@app.route("/api/wallets/bundle", methods=["GET"])
@login_required
def api_get_wallets_bundle():
    limit = request.args.get("limit", default=40, type=int)
    return jsonify({
        "wallets": db.get_wallets(),
        "transfers": db.get_transfers(limit=limit),
    })


@app.route("/api/wallets", methods=["POST"])
@login_required
def api_add_wallet():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name", "")).strip()
    if not name:
        return jsonify({"error": "Wallet name is required"}), 400
    try:
        wallet_id = db.add_wallet(
            name=name,
            icon=data.get("icon", "💵"),
            color=data.get("color", "#10B981"),
            initial_balance=_clean_float(data.get("initial_balance"), 0.0),
            is_default=_clean_bool(data.get("is_default"), False),
        )
        return jsonify({"id": wallet_id, "ok": True}), 201
    except sqlite3.IntegrityError:
        return jsonify({"error": "Wallet name already exists"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/wallets/<int:wallet_id>", methods=["PUT"])
@login_required
def api_update_wallet(wallet_id):
    data = request.get_json(silent=True) or {}
    name = str(data.get("name", "")).strip()
    if not name:
        return jsonify({"error": "Wallet name is required"}), 400
    try:
        db.update_wallet(
            wallet_id=wallet_id,
            name=name,
            icon=data.get("icon", "💵"),
            color=data.get("color", "#10B981"),
            initial_balance=_clean_float(data.get("initial_balance"), 0.0),
            is_default=_clean_bool(data.get("is_default"), False),
        )
        return jsonify({"ok": True})
    except sqlite3.IntegrityError:
        return jsonify({"error": "Wallet name already exists"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/wallets/<int:wallet_id>", methods=["DELETE"])
@login_required
def api_delete_wallet(wallet_id):
    try:
        db.delete_wallet(wallet_id)
        return jsonify({"ok": True})
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/transfers", methods=["GET"])
@login_required
def api_get_transfers():
    month = request.args.get("month")
    limit = request.args.get("limit", default=50, type=int)
    return jsonify(db.get_transfers(month=month, limit=limit))


@app.route("/api/transfers", methods=["POST"])
@login_required
def api_add_transfer():
    data = request.get_json(silent=True) or {}
    try:
        from_wallet_id = _clean_optional_int(data.get("from_wallet_id"))
        to_wallet_id = _clean_optional_int(data.get("to_wallet_id"))
        if not from_wallet_id or not to_wallet_id:
            return jsonify({"error": "Source and destination wallets are required"}), 400
        amount = _clean_float(data.get("amount"), 0.0)
        fee = _clean_float(data.get("fee"), 0.0)
        note = str(data.get("note", "")).strip()
        date_str = data.get("date")
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)
        tr_id = db.add_transfer(
            from_wallet_id,
            to_wallet_id,
            amount,
            fee,
            note,
            date_str,
            allow_overdraft=allow_overdraft,
        )
        return jsonify({"id": tr_id, "ok": True}), 201
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/transfers/<int:transfer_id>", methods=["DELETE"])
@login_required
def api_delete_transfer(transfer_id):
    db.delete_transfer(transfer_id)
    return jsonify({"ok": True})


# -------------------- CATEGORIES & CATEGORY BUDGETS --------------------

@app.route("/api/categories", methods=["GET"])
@login_required
def api_get_categories():
    cat_type = request.args.get("type")
    return jsonify(db.get_categories(cat_type))


@app.route("/api/categories", methods=["POST"])
@login_required
def api_add_category():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name", "")).strip()
    cat_type = data.get("type", "expense")
    if not name or cat_type not in ("expense", "income"):
        return jsonify({"error": "Valid category name and type are required"}), 400
    try:
        cat = db.add_category(
            name=name,
            icon=data.get("icon", "📌"),
            color=data.get("color", "#10B981"),
            cat_type=cat_type,
            monthly_budget=_clean_float(data.get("monthly_budget"), 0.0),
        )
        return jsonify(cat), 201
    except sqlite3.IntegrityError:
        return jsonify({"error": "Category name already exists"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/categories/<int:cat_id>", methods=["PUT"])
@login_required
def api_update_category(cat_id):
    data = request.get_json(silent=True) or {}
    try:
        monthly_budget = _clean_float(data.get("monthly_budget"), 0.0) if "monthly_budget" in data else None
        updated = db.update_category(
            cat_id=cat_id,
            name=data.get("name"),
            icon=data.get("icon"),
            color=data.get("color"),
            monthly_budget=monthly_budget,
        )
        if not updated:
            return jsonify({"error": "Category not found"}), 404
        return jsonify({"ok": True, "category": updated})
    except sqlite3.IntegrityError:
        return jsonify({"error": "Category name already exists"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/categories/<int:cat_id>/budget", methods=["PATCH"])
@login_required
def api_set_category_budget(cat_id):
    data = request.get_json(silent=True) or {}
    try:
        budget = _clean_float(data.get("monthly_budget"), 0.0)
        updated = db.set_category_budget(cat_id, budget)
        if not updated:
            return jsonify({"error": "Category not found"}), 404
        return jsonify({"ok": True, "category": updated})
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/categories/<int:cat_id>", methods=["DELETE"])
@login_required
def api_delete_category(cat_id):
    db.delete_category(cat_id)
    return jsonify({"ok": True})


@app.route("/api/budgets", methods=["GET"])
@login_required
def api_get_budgets():
    month = request.args.get("month")
    return jsonify(db.get_category_budgets_status(month))


# -------------------- RECURRING BILLS & SUBSCRIPTIONS --------------------

@app.route("/api/recurring", methods=["GET"])
@login_required
def api_get_recurring():
    return jsonify(db.get_recurring_bills())


@app.route("/api/recurring", methods=["POST"])
@login_required
def api_add_recurring():
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        if not title or amount <= 0:
            return jsonify({"error": "Bill title and positive amount are required"}), 400

        raw_due_day = data.get("due_day")
        due_day = int(raw_due_day) if raw_due_day not in (None, "") else 1
        raw_due_month = data.get("due_month")
        due_month = int(raw_due_month) if raw_due_month not in (None, "") else None

        bill_id = db.add_recurring_bill(
            title=title,
            amount=amount,
            category_id=_clean_optional_int(data.get("category_id")),
            wallet_id=_clean_optional_int(data.get("wallet_id")),
            frequency=data.get("frequency", "monthly"),
            due_day=due_day,
            due_month=due_month,
            icon=data.get("icon", "📅"),
            color=data.get("color", "#6366F1"),
        )
        return jsonify({"id": bill_id, "ok": True}), 201
    except sqlite3.IntegrityError:
        return jsonify({"error": "Invalid category or wallet selected"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/recurring/<int:bill_id>", methods=["PUT"])
@login_required
def api_update_recurring(bill_id):
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        if not title or amount <= 0:
            return jsonify({"error": "Bill title and positive amount are required"}), 400

        raw_due_day = data.get("due_day")
        due_day = int(raw_due_day) if raw_due_day not in (None, "") else 1
        raw_due_month = data.get("due_month")
        due_month = int(raw_due_month) if raw_due_month not in (None, "") else None

        db.update_recurring_bill(
            bill_id=bill_id,
            title=title,
            amount=amount,
            category_id=_clean_optional_int(data.get("category_id")),
            wallet_id=_clean_optional_int(data.get("wallet_id")),
            frequency=data.get("frequency", "monthly"),
            due_day=due_day,
            due_month=due_month,
            icon=data.get("icon", "📅"),
            color=data.get("color", "#6366F1"),
            is_active=_clean_bool(data.get("is_active"), True),
        )
        return jsonify({"ok": True})
    except sqlite3.IntegrityError:
        return jsonify({"error": "Invalid category or wallet selected"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/recurring/<int:bill_id>/pay", methods=["POST"])
@login_required
def api_pay_recurring(bill_id):
    data = request.get_json(silent=True) or {}
    try:
        raw_amt = data.get("amount")
        amount = float(raw_amt) if raw_amt not in (None, "") else None
        wallet_id = _clean_optional_int(data.get("wallet_id"))
        date_str = data.get("date")
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)
        res = db.pay_recurring_bill(
            bill_id,
            amount=amount,
            wallet_id=wallet_id,
            date_str=date_str,
            allow_overdraft=allow_overdraft,
        )
        if not res:
            return jsonify({"error": "Recurring bill not found"}), 404
        return jsonify({"ok": True, **res})
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/recurring/<int:bill_id>/toggle", methods=["PATCH"])
@login_required
def api_toggle_recurring(bill_id):
    db.toggle_recurring_bill(bill_id)
    return jsonify({"ok": True})


@app.route("/api/recurring/<int:bill_id>", methods=["DELETE"])
@login_required
def api_delete_recurring(bill_id):
    db.delete_recurring_bill(bill_id)
    return jsonify({"ok": True})


# -------------------- QUICK-ADD TEMPLATES --------------------

@app.route("/api/templates", methods=["GET"])
@login_required
def api_get_templates():
    return jsonify(db.get_quick_templates())


@app.route("/api/templates", methods=["POST"])
@login_required
def api_add_template():
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        tx_type = data.get("type", "expense")
        if not title or amount <= 0 or tx_type not in ("expense", "income"):
            return jsonify({"error": "Valid title, type, and positive amount are required"}), 400
        tpl_id = db.add_quick_template(
            title=title,
            amount=amount,
            tx_type=tx_type,
            category_id=_clean_optional_int(data.get("category_id")),
            wallet_id=_clean_optional_int(data.get("wallet_id")),
            icon=data.get("icon", "⚡"),
        )
        return jsonify({"id": tpl_id, "ok": True}), 201
    except sqlite3.IntegrityError:
        return jsonify({"error": "Invalid category or wallet selected"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/templates/<int:tpl_id>", methods=["PUT"])
@login_required
def api_update_template(tpl_id):
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        tx_type = data.get("type", "expense")
        if not title or amount <= 0 or tx_type not in ("expense", "income"):
            return jsonify({"error": "Invalid template data"}), 400
        db.update_quick_template(
            tpl_id=tpl_id,
            title=title,
            amount=amount,
            tx_type=tx_type,
            category_id=_clean_optional_int(data.get("category_id")),
            wallet_id=_clean_optional_int(data.get("wallet_id")),
            icon=data.get("icon", "⚡"),
        )
        return jsonify({"ok": True})
    except sqlite3.IntegrityError:
        return jsonify({"error": "Invalid category or wallet selected"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/templates/<int:tpl_id>/use", methods=["POST"])
@login_required
def api_use_template(tpl_id):
    data = request.get_json(silent=True) or {}
    try:
        raw_amt = data.get("amount")
        amount = float(raw_amt) if raw_amt not in (None, "") else None
        title = data.get("title")
        wallet_id = _clean_optional_int(data.get("wallet_id"))
        date_str = data.get("date")
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)
        tx_id = db.use_quick_template(
            tpl_id=tpl_id,
            amount=amount,
            title=title,
            wallet_id=wallet_id,
            date_str=date_str,
            allow_overdraft=allow_overdraft,
        )
        if tx_id is None:
            return jsonify({"error": "Template not found"}), 404
        return jsonify({"ok": True, "transaction_id": tx_id}), 201
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/templates/<int:tpl_id>", methods=["DELETE"])
@login_required
def api_delete_template(tpl_id):
    db.delete_quick_template(tpl_id)
    return jsonify({"ok": True})


# -------------------- TRANSACTIONS --------------------

@app.route("/api/transactions", methods=["GET"])
@login_required
def api_get_transactions():
    month = request.args.get("month")
    date_str = request.args.get("date")
    tx_type = request.args.get("type")
    search = request.args.get("search")
    cat_id = request.args.get("category_id", type=int)
    wallet_id = request.args.get("wallet_id", type=int)
    return jsonify(
        db.get_transactions(
            month=month,
            date_str=date_str,
            category_id=cat_id,
            wallet_id=wallet_id,
            tx_type=tx_type,
            search=search,
        )
    )


@app.route("/api/transactions", methods=["POST"])
@login_required
def api_add_transaction():
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        tx_type = data.get("type", "expense")
        category_id = _clean_optional_int(data.get("category_id"))
        wallet_id = _clean_optional_int(data.get("wallet_id"))
        date_str = str(data.get("date") or db.cairo_now().strftime("%Y-%m-%d")).strip()
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)
        if not title or amount <= 0 or tx_type not in ("expense", "income"):
            return jsonify({"error": "Valid title, type, and positive amount are required"}), 400
        tx_id = db.add_transaction(
            title,
            amount,
            tx_type,
            category_id,
            date_str,
            wallet_id=wallet_id,
            allow_overdraft=allow_overdraft,
        )
        return jsonify({"id": tx_id, "ok": True}), 201
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected category or wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/transactions/<int:tx_id>", methods=["PUT"])
@login_required
def api_update_transaction(tx_id):
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        tx_type = data.get("type", "expense")
        category_id = _clean_optional_int(data.get("category_id"))
        wallet_id = _clean_optional_int(data.get("wallet_id"))
        date_str = str(data.get("date") or db.cairo_now().strftime("%Y-%m-%d")).strip()
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)
        if not title or amount <= 0 or tx_type not in ("expense", "income"):
            return jsonify({"error": "Invalid transaction data"}), 400
        db.update_transaction(
            tx_id,
            title,
            amount,
            tx_type,
            category_id,
            date_str,
            wallet_id=wallet_id,
            allow_overdraft=allow_overdraft,
        )
        return jsonify({"ok": True})
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected category or wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/transactions/<int:tx_id>", methods=["DELETE"])
@login_required
def api_delete_transaction(tx_id):
    db.delete_transaction(tx_id)
    return jsonify({"ok": True})


# -------------------- SAVINGS GOALS --------------------

@app.route("/api/goals", methods=["GET"])
@login_required
def api_get_goals():
    return jsonify(db.get_goals())


@app.route("/api/goals", methods=["POST"])
@login_required
def api_add_goal():
    data = request.get_json(silent=True) or {}
    try:
        name = str(data.get("name", "")).strip()
        target = _clean_float(data.get("target_amount"), 0.0)
        current = _clean_float(data.get("current_amount"), 0.0)
        if not name or target <= 0:
            return jsonify({"error": "Goal name and positive target are required"}), 400
        goal_id = db.add_goal(
            name=name,
            target_amount=target,
            current_amount=current,
            deadline=data.get("deadline"),
            icon=data.get("icon", "🎯"),
            color=data.get("color", "#10B981"),
        )
        return jsonify({"id": goal_id, "ok": True}), 201
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/goals/<int:goal_id>", methods=["PUT"])
@login_required
def api_update_goal(goal_id):
    data = request.get_json(silent=True) or {}
    try:
        name = str(data.get("name", "")).strip()
        target = _clean_float(data.get("target_amount"), 0.0)
        if not name or target <= 0:
            return jsonify({"error": "Invalid goal data"}), 400
        db.update_goal(
            goal_id=goal_id,
            name=name,
            target_amount=target,
            deadline=data.get("deadline"),
            icon=data.get("icon", "🎯"),
            color=data.get("color", "#10B981"),
        )
        return jsonify({"ok": True})
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/goals/<int:goal_id>/contribute", methods=["POST"])
@login_required
def api_contribute_goal(goal_id):
    data = request.get_json(silent=True) or {}
    try:
        amount = _clean_float(data.get("amount"), 0.0)
        if amount == 0:
            return jsonify({"error": "Amount cannot be zero"}), 400
        note = str(data.get("note", "")).strip()
        raw_link = data.get("link_to_wallet")
        if raw_link is None:
            raw_link = data.get("record_as_expense")
        link_to_wallet = _clean_bool(raw_link, False)
        wallet_id = _clean_optional_int(data.get("wallet_id"))
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)

        new_amt = db.contribute_goal(
            goal_id,
            amount,
            note=note,
            link_to_wallet=link_to_wallet,
            wallet_id=wallet_id,
            allow_overdraft=allow_overdraft,
        )
        if new_amt is None:
            return jsonify({"error": "Goal not found"}), 404
        return jsonify({"ok": True, "current_amount": new_amt})
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/goals/<int:goal_id>", methods=["DELETE"])
@login_required
def api_delete_goal(goal_id):
    db.delete_goal(goal_id)
    return jsonify({"ok": True})


# -------------------- DEBTS & PARTIAL PAYMENTS --------------------

@app.route("/api/debts", methods=["GET"])
@login_required
def api_get_debts():
    return jsonify(db.get_debts())


@app.route("/api/debts", methods=["POST"])
@login_required
def api_add_debt():
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        direction = data.get("direction", "debit")
        due_date = data.get("due_date")
        note = str(data.get("note", "")).strip()
        if not title or amount <= 0:
            return jsonify({"error": "Valid title and positive amount are required"}), 400
        debt_id = db.add_debt(title, amount, direction, due_date, note=note)
        return jsonify({"id": debt_id, "ok": True}), 201
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/debts/<int:debt_id>", methods=["PUT"])
@login_required
def api_update_debt(debt_id):
    data = request.get_json(silent=True) or {}
    try:
        title = str(data.get("title", "")).strip()
        amount = _clean_float(data.get("amount"), 0.0)
        direction = data.get("direction", "debit")
        due_date = data.get("due_date")
        note = str(data.get("note", "")).strip()
        if not title or amount <= 0:
            return jsonify({"error": "Invalid debt data"}), 400
        db.update_debt(debt_id, title, amount, direction, due_date, note=note)
        return jsonify({"ok": True})
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/debts/<int:debt_id>/payments", methods=["POST"])
@login_required
def api_record_debt_payment(debt_id):
    data = request.get_json(silent=True) or {}
    try:
        amount = _clean_float(data.get("amount"), 0.0)
        wallet_id = _clean_optional_int(data.get("wallet_id"))
        note = str(data.get("note", "")).strip()
        date_str = data.get("date")
        link_to_balance = _clean_bool(data.get("link_to_balance"), True)
        allow_overdraft = _clean_bool(data.get("allow_overdraft"), False)
        res = db.record_debt_payment(
            debt_id=debt_id,
            amount=amount,
            wallet_id=wallet_id,
            note=note,
            date_str=date_str,
            link_to_balance=link_to_balance,
            allow_overdraft=allow_overdraft,
        )
        if not res:
            return jsonify({"error": "Debt not found"}), 404
        return jsonify({"ok": True, **res}), 201
    except db.OverdraftError as e:
        return jsonify(e.to_dict()), 409
    except sqlite3.IntegrityError:
        return jsonify({"error": "Selected wallet does not exist"}), 400
    except (ValueError, TypeError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/debts/payments/<int:payment_id>", methods=["DELETE"])
@login_required
def api_delete_debt_payment(payment_id):
    data = request.get_json(silent=True) or {}
    delete_tx = _clean_bool(request.args.get("delete_tx"), _clean_bool(data.get("delete_linked_tx"), False))
    ok = db.delete_debt_payment(payment_id, delete_linked_tx=delete_tx)
    if not ok:
        return jsonify({"error": "Payment record not found"}), 404
    return jsonify({"ok": True})


@app.route("/api/debts/<int:debt_id>/toggle", methods=["PATCH"])
@login_required
def api_toggle_debt(debt_id):
    db.toggle_debt_paid(debt_id)
    return jsonify({"ok": True})


@app.route("/api/debts/<int:debt_id>", methods=["DELETE"])
@login_required
def api_delete_debt(debt_id):
    db.delete_debt(debt_id)
    return jsonify({"ok": True})


if __name__ == "__main__":
    debug_flag = os.environ.get("FLASK_DEBUG", "0").strip() == "1"
    port = int(os.environ.get("PORT", 5000))
    app.run(debug=debug_flag, host="0.0.0.0", port=port)