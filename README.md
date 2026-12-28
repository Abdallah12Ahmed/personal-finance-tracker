<div align="center">

<br/>

<img src="./static/icon.svg" width="92" height="92" alt="Smart Finance Logo" />

# Smart Finance

### Personal Finance, Multi-Wallet & Budget Hub

*A self-hosted, privacy-first **Installable PWA** built with Python, Flask, SQLite, and Vanilla JavaScript — engineered for multi-wallet accounting, smart daily caps, interactive analytics, and sanitized backups.*

<br/>

<!-- Dark-Glass Tech Stack Dock -->
<p>
  <img src="https://img.shields.io/badge/Python-3.10+-161B22?style=for-the-badge&logo=python&logoColor=3776AB&labelColor=0D1117" alt="Python" />
  <img src="https://img.shields.io/badge/Flask-3.0-161B22?style=for-the-badge&logo=flask&logoColor=F8FAFC&labelColor=0D1117" alt="Flask" />
  <img src="https://img.shields.io/badge/SQLite-11%20Tables-161B22?style=for-the-badge&logo=sqlite&logoColor=38BDF8&labelColor=0D1117" alt="SQLite" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-Dark_Glass-161B22?style=for-the-badge&logo=tailwindcss&logoColor=38BDF8&labelColor=0D1117" alt="Tailwind CSS" />
  <img src="https://img.shields.io/badge/Chart.js-4.4-161B22?style=for-the-badge&logo=chartdotjs&logoColor=FF6384&labelColor=0D1117" alt="Chart.js" />
  <img src="https://img.shields.io/badge/PWA-Installable-161B22?style=for-the-badge&logo=pwa&logoColor=A855F7&labelColor=0D1117" alt="PWA" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-161B22?style=for-the-badge&logo=opensourceinitiative&logoColor=10B981&labelColor=0D1117" alt="MIT License" /></a>
</p>

<!-- Quick Jump Navigation -->
<p>
  <a href="#-at-a-glance">At a Glance</a> &nbsp;•&nbsp;
  <a href="#-feature-matrix">Features</a> &nbsp;•&nbsp;
  <a href="#-system-architecture">Architecture</a> &nbsp;•&nbsp;
  <a href="#-security--privacy-by-design">Security</a> &nbsp;•&nbsp;
  <a href="#-quick-start">Quick Start</a> &nbsp;•&nbsp;
  <a href="#-production-deployment">Deployment</a>
</p>

<!-- Live Demo Callout (Replace # with your Render URL once deployed) -->
> **Default Unlock PIN:** `1234` &nbsp;|&nbsp; Configurable via the `APP_PIN` environment variable.

</div>

<br/>

---

### `// At a Glance`

<table>
  <tr>
    <td width="25%" align="center">
      <h3>9 Views · 13 Modals</h3>
      <sub>Responsive SPA with focus-trapped ARIA dialogs &amp; mobile sheet navigation</sub>
    </td>
    <td width="25%" align="center">
      <h3>11 SQLite Tables</h3>
      <sub>Normalized schema with 8 indexes &amp; non-destructive auto-migrations</sub>
    </td>
    <td width="25%" align="center">
      <h3>4 Export Formats</h3>
      <sub>2x Retina PNG, Dark PDF, Arabic-safe CSV &amp; sanitized <code>.db</code> backups</sub>
    </td>
    <td width="25%" align="center">
      <h3>Zero-Cache API PWA</h3>
      <sub>Offline shell fallback with strict no-cache policy on <code>/api/*</code> routes</sub>
    </td>
  </tr>
</table>

<br/>

---

### `// Feature Matrix`

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Multi-Wallet Accounting &amp; Overdraft Guard</h4>
      Manage Cash, Bank, and E-Wallets with live running balances, inter-wallet transfers with optional fees, and server-side <strong>HTTP <code>409 Conflict</code> overdraft confirmation</strong> before allowing a negative balance.
      <br/><br/>
      <code>Wallets</code> <code>Transfers</code> <code>409 Overdraft Guard</code>
    </td>
    <td width="50%" valign="top">
      <h4>Smart Daily Cap &amp; Category Budgets</h4>
      Switch between <strong>Manual Daily Cap</strong> (with yesterday's surplus rollover) and <strong>Auto Smart Mode</strong> (divides remaining monthly budget by remaining days), backed by a 7-day dot bar, streak tracker, and per-category pace projections.
      <br/><br/>
      <code>Daily Rollover</code> <code>Streak Engine</code> <code>Pace Forecast</code>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>Recurring Bills &amp; 1-Tap Shortcuts</h4>
      Track weekly, monthly, and yearly fixed obligations with overdue/due-soon alert badges and 1-click payment logging, alongside usage-ranked <strong>Quick-Add Shortcuts</strong> for instant daily entries.
      <br/><br/>
      <code>Subscriptions</code> <code>Due Alerts</code> <code>Quick Templates</code>
    </td>
    <td width="50%" valign="top">
      <h4>Partial Debt Settlements &amp; Savings Goals</h4>
      Log Credit &amp; Debit installments (25% / 50% / Full) with optional two-way wallet sync, and track savings goals with deposit/withdrawal controls and automated <code>daily_needed</code> deadline pacing.
      <br/><br/>
      <code>Credit/Debit</code> <code>Installments</code> <code>Goal Pacing</code>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>Interactive Analytics &amp; Category Deep-Dive</h4>
      Explore spending through a <strong>Chart.js</strong> Doughnut chart (custom center-text hover plugin), 6-month Income vs. Expense trends, and click-through Category Deep-Dive drawers with peak-weekday insights.
      <br/><br/>
      <code>Chart.js</code> <code>6-Month Trends</code> <code>Deep-Dive Drawer</code>
    </td>
    <td width="50%" valign="top">
      <h4>Executive Reports, Exports &amp; Installable PWA</h4>
      Generate daily and monthly summaries with lazy-loaded <strong>2x PNG</strong> (<code>html2canvas</code>), dark-themed <strong>PDF</strong> (<code>jsPDF</code>), native <strong>Web Share API</strong> fallback, and Excel-ready <strong>UTF-8 BOM CSV</strong>.
      <br/><br/>
      <code>PNG / PDF / CSV</code> <code>Web Share API</code> <code>Service Worker</code>
    </td>
  </tr>
</table>

<br/>

---

### `// System Architecture`

```mermaid
flowchart LR
    subgraph Client ["Installable PWA Client (Vanilla JS + Tailwind + Chart.js)"]
        UI["9-Tab Dark-Glass SPA<br/>13 Focus-Trapped Modals"]
        SW["Service Worker (sw.js)<br/>Shell Cache · Zero API Cache"]
        EXP["Lazy Exporters<br/>html2canvas · jsPDF · Web Share"]
    end

    subgraph Server ["Flask REST Backend (app.py)"]
        AUTH["Auth &amp; Lockout Guard<br/>Session Cookies · Security Headers"]
        API["Single-Request /api/bootstrap<br/>&amp; CRUD / Analytics Endpoints"]
        STREAM["Export Streams<br/>UTF-8 BOM CSV · Sanitized Backup"]
    end

    subgraph Storage ["SQLite Engine (database.py)"]
        DB[("expenses.db<br/>11 Tables · 8 Indexes<br/>Auto-Migrations")]
    end

    UI -->|"JSON over Fetch (15s Timeout)"| AUTH
    SW -.->|"Network-First Shell / Offline Fallback"| UI
    AUTH --> API
    API -->|"Context-Managed Transactions"| DB
    UI --> EXP
    API --> STREAM
    DB -->|"Online Backup API (Auth Stripped)"| STREAM
```

<br/>

---

### `// Security & Privacy by Design`

| Security Layer | Implementation Detail |
| :--- | :--- |
| **PIN Hashing & Lockout** | Salted `Werkzeug` password hashes (`scrypt`/`pbkdf2`) with transparent legacy SHA-256 upgrade and persistent progressive cooldowns (`5s` → `15s` → `15 min` lockout after 5 failed attempts). |
| **Session & Idle Protection** | Configurable auto-lock on inactivity (including background tab checks via `visibilitychange`), optional lock-on-tab-close, `HttpOnly` + `SameSite=Lax` cookies, and automatic `Secure` flag over HTTPS. |
| **Sanitized SQLite Backups** | `create_sanitized_backup()` uses SQLite's online `backup()` API into a temp file and strips `app_pin_hash`, `pin_failed_attempts`, and `pin_locked_until` before streaming. |
| **Privacy Eye Mode** | One-click global toggle blurs and masks all wallet balances, KPIs, chart tooltips, and report figures across every view (persisted in user profile). |
| **Hardened HTTP Headers** | Applies `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and `Cache-Control: no-store` on all `/api/*` endpoints. |

<br/>

---

### `// Technical Blueprint`

<details>
<summary><strong>Project Structure</strong></summary>

```text
personal-finance-tracker/
├── app.py                  # Flask REST API, auth middleware, security headers & export routes
├── database.py             # SQLite schema, non-destructive migrations, analytics & sanitized backups
├── templates/
│   └── index.html          # Dark-glass responsive SPA UI, 9 tabs & 13 accessible ARIA modals
├── static/
│   ├── app.js              # Frontend state, Chart.js plugins, focus traps, auto-lock & exporters
│   ├── sw.js               # PWA Service Worker (shell cache + strict zero-API-cache policy)
│   ├── manifest.json       # Web App Manifest for desktop & mobile standalone installation
│   └── icon.svg            # Adaptive vector app icon
├── requirements.txt        # Flask, Werkzeug & Gunicorn
├── .env.example            # Environment variable template
├── .gitignore              # Excludes local .db files, reports, caches & .env
├── LICENSE                 # MIT License
└── README.md
```

</details>

<details>
<summary><strong>SQLite Schema (11 Normalized Tables + 8 Indexes)</strong></summary>

* **Core Ledger:** `wallets`, `wallet_transfers`, `categories`, `transactions`
* **Planning & Automation:** `recurring_bills`, `quick_templates`
* **Debts & Goals:** `debts`, `debt_payments`, `savings_goals`, `goal_contributions`
* **Configuration & Auth:** `settings` *(key-value store for profile, currency, daily cap rules, and salted PIN state)*

</details>

<details>
<summary><strong>REST API Surface</strong></summary>

| Domain | Endpoints |
| :--- | :--- |
| **Auth & Bootstrap** | `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/bootstrap` |
| **Wallets & Transfers** | `GET/POST /api/wallets`, `PUT/DELETE /api/wallets/<id>`, `GET /api/wallets/bundle`, `GET/POST /api/transfers`, `DELETE /api/transfers/<id>` |
| **Transactions & Templates** | `GET/POST /api/transactions`, `PUT/DELETE /api/transactions/<id>`, `GET/POST /api/templates`, `POST /api/templates/<id>/use` |
| **Budgets, Bills & Analytics** | `GET /api/dashboard`, `GET /api/budgets`, `GET /api/analytics/category/<id>`, `GET/POST /api/recurring`, `POST /api/recurring/<id>/pay` |
| **Goals & Debts** | `GET/POST /api/goals`, `POST /api/goals/<id>/contribute`, `GET/POST /api/debts`, `POST /api/debts/<id>/payments` |
| **Reports, Profile & Exports** | `GET /api/reports/daily`, `GET /api/reports/monthly`, `GET/PUT /api/profile`, `PUT /api/profile/pin`, `GET /api/export/csv`, `GET /api/export/backup` |

</details>

<br/>

---

### `// Quick Start`

**1. Clone the repository & create a virtual environment**
```bash
git clone [https://github.com/Abdallah12Ahmed/personal-finance-tracker.git](https://github.com/Abdallah12Ahmed/personal-finance-tracker.git)
cd personal-finance-tracker
python -m venv .venv
```

Activate the environment:
* **Windows (PowerShell):** `.\.venv\Scripts\Activate.ps1`
* **macOS / Linux:** `source .venv/bin/activate`

**2. Install dependencies & configure environment**
```bash
pip install -r requirements.txt
cp .env.example .env
```

**3. Run locally**
```bash
python app.py
```

Open **`http://127.0.0.1:5000`** in your browser and unlock with the default PIN **`1234`**.

<br/>

---

### `// Production Deployment`

Ready out of the box for **Render**, **PythonAnywhere**, or any WSGI-compatible Linux host:

```bash
gunicorn app:app --bind 0.0.0.0:$PORT
```

| Environment Variable | Required | Default | Description |
| :--- | :---: | :---: | :--- |
| `SECRET_KEY` | Yes (Prod) | Dev fallback | Cryptographic key used to sign Flask session cookies |
| `APP_PIN` | Recommended | `1234` | Initial 4–8 digit unlock PIN seeded on first boot |
| `FLASK_DEBUG` | No | `0` | Set to `1` only during local development |
| `PORT` | Auto (Render) | `5000` | Server bind port |

<br/>

---

### `// License`

Released under the **[MIT License](LICENSE)** — free to self-host, customize, and build upon.
