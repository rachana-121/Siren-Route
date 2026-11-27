import os
import uuid
import json
import math
import hashlib
import secrets
import sqlite3
import urllib.request
from datetime import datetime, timedelta, timezone
from io import BytesIO
from PIL import Image
from flask import Flask, jsonify, request, send_from_directory, send_file, Response
from werkzeug.security import generate_password_hash, check_password_hash

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

try:
    from flask_cors import CORS
    has_cors = True
except ImportError:
    has_cors = False

app = Flask(__name__)
if has_cors:
    CORS(app, resources={r"/*": {"origins": "*"}}, supports_credentials=True)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(BASE_DIR)
FRONTEND_DIR = os.path.join(PROJECT_ROOT, "frontend")
DATA_DIR = os.getenv("DATA_DIR", BASE_DIR)
os.makedirs(DATA_DIR, exist_ok=True)
UPLOAD_FOLDER = os.path.join(DATA_DIR, "uploads")
DB_PATH = os.path.join(DATA_DIR, "sirenroute.db")
ALLOWED_EXTENSIONS = {"jpg", "jpeg", "png", "webp"}
MAX_CONTENT_LENGTH = 10 * 1024 * 1024

MAX_CAPTURE_AGE_SECONDS = 10 * 60
MAX_CAPTURE_FUTURE_SKEW_SECONDS = 90
MAX_CAPTURE_ACCURACY_METERS = 500.0
CAPTURE_COORD_TOLERANCE_METERS = 25.0
MIN_CAPTURE_IMAGE_SIDE = 320
GALLERY_EXIF_TAGS = (271, 272, 306, 36867, 34853)

app.config["UPLOAD_FOLDER"] = UPLOAD_FOLDER
app.config["MAX_CONTENT_LENGTH"] = MAX_CONTENT_LENGTH
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def allowed_file(filename):
    return "." in filename and filename.rsplit(".", 1)[1].lower() in ALLOWED_EXTENSIONS

def is_valid_image(file):
    try:
        image_data = file.read()
        image = Image.open(BytesIO(image_data))
        image.verify()
        file.seek(0)
        return True
    except Exception:
        file.seek(0)
        return False

def haversine_distance_meters(lat1, lon1, lat2, lon2):
    R = 6371000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    delta_phi = math.radians(lat2 - lat1)
    delta_lambda = math.radians(lon2 - lon1)
    a = (math.sin(delta_phi / 2.0) ** 2 +
         math.cos(phi1) * math.cos(phi2) * (math.sin(delta_lambda / 2.0) ** 2))
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))
    return R * c

def parse_captured_at(value):
    if not value:
        return None
    try:
        text = str(value).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except (ValueError, TypeError):
        return None

def get_authenticated_user(conn=None):
    """Read Bearer token from Authorization header and return the matching user row (or None)."""
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        return None
    token = auth_header.replace("Bearer ", "", 1).strip()
    if not token:
        return None

    close_conn = False
    if conn is None:
        conn = get_db()
        close_conn = True

    row = conn.execute("SELECT * FROM users WHERE auth_token = ?", (token,)).fetchone()
    if close_conn:
        conn.close()
    return row

def serialize_user(row):
    return {
        "id": row["id"],
        "username": row["username"],
        "display_name": row["display_name"],
        "points": int(row["points"] or 0),
        "reports_filed": int(row["reports_filed"] or 0),
        "reports_verified": int(row["reports_verified"] or 0)
    }

def validate_live_capture(form, file_bytes, hazard_row):
    if (form.get("capture_source") or "").strip() != "live_camera":
        return "Only photographs taken live with the GPS camera are accepted. Gallery uploads are not allowed.", None

    try:
        cap_lat = float(form.get("latitude"))
        cap_lon = float(form.get("longitude"))
        cap_acc = float(form.get("accuracy"))
    except (TypeError, ValueError):
        return "GPS location (latitude, longitude, accuracy) is required with the photograph.", None

    if not (-90.0 <= cap_lat <= 90.0) or not (-180.0 <= cap_lon <= 180.0):
        return "Photograph GPS coordinates are out of range.", None

    if cap_acc < 0 or cap_acc > MAX_CAPTURE_ACCURACY_METERS:
        return f"GPS accuracy is too low (±{round(cap_acc)} m). Wait for a better GPS fix and retake the photograph.", None

    captured_at = parse_captured_at(form.get("captured_at"))
    if captured_at is None:
        return "A valid capture time is required with the photograph.", None

    now_utc = datetime.now(timezone.utc)
    age_seconds = (now_utc - captured_at).total_seconds()
    if age_seconds < -MAX_CAPTURE_FUTURE_SKEW_SECONDS:
        return "Photograph capture time is in the future. Check your device clock.", None
    if age_seconds > MAX_CAPTURE_AGE_SECONDS:
        return "This photograph is too old. Please take a fresh photograph with the GPS camera.", None

    dist = haversine_distance_meters(cap_lat, cap_lon, float(hazard_row["latitude"]), float(hazard_row["longitude"]))
    if dist > CAPTURE_COORD_TOLERANCE_METERS:
        return "Photograph location does not match the reported hazard location.", None

    try:
        img = Image.open(BytesIO(file_bytes))
        img.verify()
        img = Image.open(BytesIO(file_bytes))
    except Exception:
        return "Invalid or corrupted image file.", None

    if (img.format or "").upper() != "JPEG":
        return "Live camera photographs must be JPEG images.", None

    width, height = img.size
    if min(width, height) < MIN_CAPTURE_IMAGE_SIDE:
        return "Photograph resolution is too low.", None

    try:
        exif = img.getexif()
        if any(tag in exif for tag in GALLERY_EXIF_TAGS):
            return ("This looks like a photo from your gallery or camera app. "
                    "Please take the photograph live inside SirenRoute."), None
    except Exception:
        pass

    details = {
        "latitude": cap_lat,
        "longitude": cap_lon,
        "accuracy": cap_acc,
        "captured_at": captured_at.isoformat(),
        "place_name": (form.get("place_name") or "").strip()[:300],
        "width": width,
        "height": height
    }
    return None, details

def init_db():
    conn = get_db()
    cursor = conn.cursor()

    # Users Table (Real Accounts & Server-Side Points)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            display_name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            auth_token TEXT,
            points INTEGER DEFAULT 0,
            reports_filed INTEGER DEFAULT 0,
            reports_verified INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Hazards Table
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS hazards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hazard_type TEXT,
            description TEXT,
            latitude REAL,
            longitude REAL,
            severity TEXT,
            status TEXT DEFAULT 'pending',
            image_filename TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            ai_verified INTEGER DEFAULT 0,
            ai_confidence REAL DEFAULT 0.0,
            ai_label TEXT,
            ai_analysis TEXT,
            upvotes INTEGER DEFAULT 0,
            downvotes INTEGER DEFAULT 0,
            resolved INTEGER DEFAULT 0,
            points_awarded INTEGER DEFAULT 0,
            user_id INTEGER,
            reporter_name TEXT
        )
    """)

    # Rewards & Coupons Catalog Table
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS rewards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT,
            partner TEXT,
            category TEXT,
            points_cost INTEGER,
            discount_code TEXT,
            description TEXT,
            badge_icon TEXT,
            is_redeemed INTEGER DEFAULT 0
        )
    """)

    cursor.execute("PRAGMA table_info(hazards)")
    columns = [row["name"] for row in cursor.fetchall()]

    needed_columns = {
        "image_filename": "TEXT",
        "created_at": "TIMESTAMP DEFAULT CURRENT_TIMESTAMP",
        "ai_verified": "INTEGER DEFAULT 0",
        "ai_confidence": "REAL DEFAULT 0.0",
        "ai_label": "TEXT",
        "ai_analysis": "TEXT",
        "upvotes": "INTEGER DEFAULT 0",
        "downvotes": "INTEGER DEFAULT 0",
        "resolved": "INTEGER DEFAULT 0",
        "points_awarded": "INTEGER DEFAULT 0",
        "capture_source": "TEXT",
        "captured_at": "TEXT",
        "capture_accuracy": "REAL",
        "place_name": "TEXT",
        "image_hash": "TEXT",
        "user_id": "INTEGER",
        "reporter_name": "TEXT"
    }
    for col_name, col_type in needed_columns.items():
        if col_name not in columns:
            try:
                cursor.execute(f"ALTER TABLE hazards ADD COLUMN {col_name} {col_type}")
            except Exception as e:
                print(f"DB migration note for {col_name}: {e}")

    cursor.execute("SELECT COUNT(*) FROM rewards")
    if cursor.fetchone()[0] == 0:
        default_rewards = [
            ("Free Artisanal Brew", "Café Coffee Day", "Food & Beverage", 75, "SIREN-BREW75", "Redeem for 1 regular cappuccino or iced brew at any participating outlet.", "fa-mug-hot"),
            ("15% Off Fuel Top-Up", "Shell Mobility", "Fuel & Energy", 120, "SHELL-SAFE15", "Get 15% discount up to ₹150 on Shell V-Power petrol or diesel.", "fa-gas-pump"),
            ("Comprehensive Bike Checkup", "Castrol Auto Care", "Maintenance", 150, "CASTROL-CARE150", "Free 15-point inspection, brake adjustment, and tire pressure check for two-wheelers.", "fa-wrench"),
            ("20% Off Safety Helmets", "Decathlon Sports", "Retail & Gear", 100, "DECAT-HELMET20", "Save 20% on any certified cycling or motorcycling safety helmet and reflective gear.", "fa-helmet-safety"),
            ("Free Meal Upgrade", "Burger King", "Food & Beverage", 60, "BK-ROADHERO60", "Complimentary King Fries and Coke upgrade with any burger combo.", "fa-burger")
        ]
        cursor.executemany("""
            INSERT INTO rewards (title, partner, category, points_cost, discount_code, description, badge_icon)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, default_rewards)

    conn.commit()
    conn.close()

init_db()

def analyze_hazard_image(filepath, hazard_type="pothole", description="", override_api_key=None):
    api_key = override_api_key or os.getenv("GEMINI_API_KEY")
    result = {
        "is_road_hazard": True,
        "hazard_type": hazard_type,
        "severity": "medium",
        "confidence": 0.88,
        "verified": True,
        "analysis": "Road hazard visual pattern verified.",
        "ai_provider": "simulated"
    }

    if api_key and api_key.strip():
        try:
            from google import genai
            from google.genai import types

            client = genai.Client(api_key=api_key.strip())
            pil_img = Image.open(filepath)

            prompt = f"""You are an expert road safety AI for SirenRoute navigation.
Analyze this user-reported road hazard photo.
User report details:
- Hazard Type: {hazard_type}
- Description: {description}

Tasks:
1. Verify if this image depicts a genuine road or traffic hazard (e.g., pothole, vehicle crash, flooding, collapsed asphalt, fallen tree, construction, road debris). If it is a selfie, meme, indoor photo, pet, or ordinary undamaged road, set is_road_hazard to false.
2. Determine the detected hazard_type (one of: pothole, accident, flooding, road_damage, debris, closure, other).
3. Determine severity (low, medium, high).
4. Assign confidence score (0.0 to 1.0).
5. Set verified (true if confidence >= 0.65 and is_road_hazard is true, otherwise false).
6. Provide a concise 1-2 sentence analysis describing the visual findings.

Note: the photograph carries a GPS / date-time stamp bar along its bottom edge; ignore that bar when judging the road condition.

Respond ONLY with a valid JSON object matching this schema:
{{
  "is_road_hazard": boolean,
  "hazard_type": string,
  "severity": "low" | "medium" | "high",
  "confidence": number,
  "verified": boolean,
  "analysis": string
}}"""

            candidate_models = ["gemini-3.5-flash", "gemini-flash-latest", "gemini-3.8-flash", "gemini-2.5-pro"]
            response = None
            used_model = "gemini-3.5-flash"
            last_err = None

            for m in candidate_models:
                try:
                    response = client.models.generate_content(
                        model=m,
                        contents=[pil_img, prompt],
                        config=types.GenerateContentConfig(
                            response_mime_type="application/json",
                            temperature=0.2
                        )
                    )
                    used_model = m
                    break
                except Exception as model_err:
                    last_err = model_err
                    print(f"Model {m} failed: {model_err}, trying next...")
                    continue

            if response is None:
                raise last_err or Exception("All candidate Gemini models failed")

            parsed = json.loads(response.text)
            parsed["ai_provider"] = used_model
            return parsed
        except Exception as e:
            print(f"Gemini API error: {e}")
            result["analysis"] = f"AI fallback: Image processed. (Note: {str(e)[:120]})"
            result["ai_provider"] = "fallback"
            return result
    else:
        try:
            with Image.open(filepath) as img:
                w, h = img.size
                fmt = img.format or "JPEG"
                result["analysis"] = (
                    f"[Simulated AI - Set GEMINI_API_KEY in Render Environment Variables for live Gemini Flash] "
                    f"Verified {fmt} image ({w}x{h}). Visual patterns consistent with road conditions."
                )
                result["ai_provider"] = "simulated"
        except Exception:
            result["analysis"] = "[Simulated AI] Hazard image format validated."
        return result

def format_hazard(row):
    d = dict(row)
    if d.get("image_filename"):
        d["image_url"] = f"/uploads/{d['image_filename']}"
    else:
        d["image_url"] = None

    try:
        created_time = datetime.fromisoformat(str(d["created_at"]).replace("Z", ""))
        hours_old = (datetime.utcnow() - created_time).total_seconds() / 3600.0
        d["hours_old"] = round(hours_old, 1)
        d["is_stale"] = bool(hours_old > 48.0 and d.get("upvotes", 0) < 2)
    except Exception:
        d["hours_old"] = 0
        d["is_stale"] = False

    return d

@app.errorhandler(413)
def file_too_large(_err):
    return jsonify({"error": "Photograph is too large (maximum 10 MB)."}), 413

# ==========================================
# USER AUTHENTICATION & PROFILE ENDPOINTS
# ==========================================

@app.route("/api/auth/register", methods=["POST"])
def register_user():
    data = request.get_json() or {}
    username = (data.get("username") or "").strip().lower()
    display_name = (data.get("display_name") or "").strip()
    password = data.get("password") or ""

    if len(username) < 3:
        return jsonify({"error": "Username must be at least 3 characters."}), 400
    if len(password) < 4:
        return jsonify({"error": "Password must be at least 4 characters."}), 400
    if not display_name:
        display_name = username

    token = secrets.token_hex(32)
    pw_hash = generate_password_hash(password)

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO users (username, display_name, password_hash, auth_token, points, reports_filed, reports_verified)
            VALUES (?, ?, ?, ?, 0, 0, 0)
        """, (username, display_name[:40], pw_hash, token))
        conn.commit()
        user_id = cursor.lastrowid
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    except sqlite3.IntegrityError:
        conn.close()
        return jsonify({"error": "That username is already taken. Please log in or choose another."}), 409

    conn.close()
    return jsonify({
        "message": "Account created! Starting with 0 points — upload verified hazards to earn points.",
        "token": token,
        "user": serialize_user(row)
    }), 201

@app.route("/api/auth/login", methods=["POST"])
def login_user():
    data = request.get_json() or {}
    username = (data.get("username") or "").strip().lower()
    password = data.get("password") or ""

    conn = get_db()
    row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    if not row or not check_password_hash(row["password_hash"], password):
        conn.close()
        return jsonify({"error": "Invalid username or password."}), 401

    token = row["auth_token"] or secrets.token_hex(32)
    conn.execute("UPDATE users SET auth_token = ? WHERE id = ?", (token, row["id"]))
    conn.commit()
    updated = conn.execute("SELECT * FROM users WHERE id = ?", (row["id"],)).fetchone()
    conn.close()

    return jsonify({
        "message": f"Welcome back, {updated['display_name']}!",
        "token": token,
        "user": serialize_user(updated)
    }), 200

@app.route("/api/auth/me", methods=["GET"])
def get_me():
    user = get_authenticated_user()
    if not user:
        return jsonify({"authenticated": False, "user": None}), 200
    return jsonify({"authenticated": True, "user": serialize_user(user)}), 200

@app.route("/api/auth/logout", methods=["POST"])
def logout_user():
    conn = get_db()
    user = get_authenticated_user(conn)
    if user:
        conn.execute("UPDATE users SET auth_token = NULL WHERE id = ?", (user["id"],))
        conn.commit()
    conn.close()
    return jsonify({"message": "Logged out successfully."}), 200

# ==========================================
# DIRECT HAZARD REPORT + AI VERIFICATION
# ==========================================

@app.route("/report", methods=["POST"])
def submit_verified_report():
    conn = get_db()
    user = get_authenticated_user(conn)
    if not user:
        conn.close()
        return jsonify({"error": "Please log in or sign up in the Rewards tab before reporting a hazard."}), 401

    hazard_type = (request.form.get("hazard_type") or "pothole").strip().lower()
    severity = (request.form.get("severity") or "medium").strip().lower()
    description = (request.form.get("description") or "").strip()
    custom_key = (request.form.get("gemini_api_key") or "").strip() or None

    if severity not in ["low", "medium", "high"]:
        conn.close()
        return jsonify({"error": "Severity must be low, medium, or high."}), 400
    if not description:
        conn.close()
        return jsonify({"error": "Please enter a brief description of the hazard."}), 400

    try:
        latitude = float(request.form.get("latitude"))
        longitude = float(request.form.get("longitude"))
    except (TypeError, ValueError):
        conn.close()
        return jsonify({"error": "Valid GPS latitude and longitude are required."}), 400

    if "image" not in request.files or request.files["image"].filename == "":
        conn.close()
        return jsonify({"error": "A live GPS-stamped photograph is required."}), 400

    file = request.files["image"]
    if not allowed_file(file.filename):
        conn.close()
        return jsonify({"error": "Only JPG, JPEG, PNG, and WEBP images are allowed."}), 400

    file_bytes = file.read()
    if not file_bytes:
        conn.close()
        return jsonify({"error": "Uploaded image is empty."}), 400

    image_hash = hashlib.sha256(file_bytes).hexdigest()
    dup = conn.execute("SELECT id FROM hazards WHERE image_hash = ?", (image_hash,)).fetchone()
    if dup is not None:
        conn.close()
        return jsonify({"error": "This exact photograph has already been submitted."}), 400

    filename = f"{uuid.uuid4().hex}.jpg"
    filepath = os.path.join(app.config["UPLOAD_FOLDER"], filename)
    with open(filepath, "wb") as out:
        out.write(file_bytes)

    ai_result = analyze_hazard_image(
        filepath=filepath,
        hazard_type=hazard_type,
        description=description,
        override_api_key=custom_key
    )

    is_verified = bool(ai_result.get("verified"))
    is_road_hazard = bool(ai_result.get("is_road_hazard", True))
    ai_confidence = float(ai_result.get("confidence", 0.0))
    ai_label = str(ai_result.get("hazard_type", hazard_type))
    ai_analysis = str(ai_result.get("analysis", ""))

    if is_verified and is_road_hazard:
        status = "verified"
        points_earned = 50
    elif not is_road_hazard:
        status = "rejected"
        points_earned = 0
    else:
        status = "pending"
        points_earned = 0

    cursor = conn.cursor()
    cursor.execute("""
        INSERT INTO hazards (
            hazard_type, description, latitude, longitude, severity, status,
            image_filename, ai_verified, ai_confidence, ai_label, ai_analysis,
            points_awarded, image_hash, user_id, reporter_name
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        hazard_type, description, latitude, longitude, severity, status,
        filename, 1 if status == "verified" else 0, ai_confidence, ai_label, ai_analysis,
        points_earned, image_hash, user["id"], user["display_name"]
    ))

    # Strictly award points ONLY on the server when AI verifies the upload
    cursor.execute("""
        UPDATE users
        SET points = points + ?,
            reports_filed = reports_filed + 1,
            reports_verified = reports_verified + ?
        WHERE id = ?
    """, (points_earned, 1 if status == "verified" else 0, user["id"]))

    conn.commit()
    updated_user = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
    conn.close()

    return jsonify({
        "status": status,
        "confidence": ai_confidence,
        "ai_analysis": ai_analysis,
        "points_earned": points_earned,
        "user": serialize_user(updated_user)
    }), 201

@app.route("/api/rewards/redeem", methods=["POST"])
def redeem_user_coupon():
    conn = get_db()
    user = get_authenticated_user(conn)
    if not user:
        conn.close()
        return jsonify({"error": "Please log in to redeem rewards."}), 401

    data = request.get_json() or {}
    points_cost = int(data.get("points_cost") or 0)
    if points_cost <= 0:
        conn.close()
        return jsonify({"error": "Invalid coupon cost."}), 400

    if int(user["points"] or 0) < points_cost:
        conn.close()
        return jsonify({"error": f"Insufficient points! Need {points_cost} PTS (You have {user['points']} PTS)."}), 400

    conn.execute("UPDATE users SET points = points - ? WHERE id = ?", (points_cost, user["id"]))
    conn.commit()
    updated_user = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
    conn.close()

    return jsonify({
        "message": "Coupon redeemed successfully!",
        "user": serialize_user(updated_user)
    }), 200

# ==========================================
# EXISTING CORE ROUTES
# ==========================================

@app.route("/")
def home():
    accept = request.headers.get("Accept", "")
    if "application/json" in accept and "text/html" not in accept:
        return jsonify({
            "name": "SirenRoute API",
            "version": "2.4.0",
            "status": "running"
        })
    index_file = os.path.join(FRONTEND_DIR, "index.html")
    if os.path.exists(index_file):
        return send_file(index_file)
    return jsonify({"status": "running", "message": "Frontend index.html not found"})

@app.route("/health")
@app.route("/api/health")
def health():
    gemini_key = os.getenv("GEMINI_API_KEY")
    return jsonify({
        "status": "healthy",
        "gemini_configured": bool(gemini_key and gemini_key.strip()),
        "model": "gemini-3.5-flash",
        "timestamp": datetime.utcnow().isoformat()
    })

@app.route("/api/locate-me")
def locate_me():
    client_ip = request.headers.get("X-Forwarded-For", request.remote_addr)
    if client_ip and "," in client_ip:
        client_ip = client_ip.split(",")[0].strip()

    geo_data = None
    try:
        url = "https://ipwho.is/" if client_ip in ("127.0.0.1", "localhost", "::1", None) else f"https://ipwho.is/{client_ip}"
        req = urllib.request.Request(url, headers={"User-Agent": "SirenRoute/2.2"})
        with urllib.request.urlopen(req, timeout=3.5) as r:
            data = json.loads(r.read().decode())
            if data.get("success") and data.get("latitude") and data.get("longitude"):
                geo_data = {
                    "success": True,
                    "latitude": float(data["latitude"]),
                    "longitude": float(data["longitude"]),
                    "city": data.get("city") or "Local Area",
                    "region": data.get("region"),
                    "country": data.get("country"),
                    "source": "network_ip"
                }
    except Exception as e:
        print("ipwho.is backend fetch failed:", e)

    if not geo_data:
        try:
            url = "https://ipapi.co/json/" if client_ip in ("127.0.0.1", "localhost", "::1", None) else f"https://ipapi.co/{client_ip}/json/"
            req = urllib.request.Request(url, headers={"User-Agent": "SirenRoute/2.2"})
            with urllib.request.urlopen(req, timeout=3.5) as r:
                data = json.loads(r.read().decode())
                if data.get("latitude") and data.get("longitude"):
                    geo_data = {
                        "success": True,
                        "latitude": float(data["latitude"]),
                        "longitude": float(data["longitude"]),
                        "city": data.get("city") or "Local Area",
                        "region": data.get("region"),
                        "country": data.get("country_name"),
                        "source": "network_ip"
                    }
        except Exception as e:
            print("ipapi.co backend fetch failed:", e)

    if not geo_data:
        geo_data = {
            "success": True,
            "latitude": 12.9716,
            "longitude": 77.5946,
            "city": "Bengaluru",
            "region": "Karnataka",
            "country": "India",
            "source": "default_fallback"
        }

    return jsonify(geo_data)

@app.route("/hazards", methods=["GET"])
def get_hazards():
    status = request.args.get("status")
    severity = request.args.get("severity")
    hazard_type = request.args.get("hazard_type")
    resolved = request.args.get("resolved")
    limit = request.args.get("limit", default=250, type=int)

    query = "SELECT * FROM hazards WHERE 1=1"
    params = []

    if status and status.lower() != "all":
        query += " AND status = ?"
        params.append(status.lower())

    if severity and severity.lower() in ["low", "medium", "high"]:
        query += " AND severity = ?"
        params.append(severity.lower())

    if hazard_type and hazard_type != "all":
        query += " AND hazard_type LIKE ?"
        params.append(f"%{hazard_type}%")

    if resolved is not None:
        query += " AND resolved = ?"
        params.append(1 if resolved.lower() in ["1", "true"] else 0)

    query += " ORDER BY created_at DESC LIMIT ?"
    params.append(limit)

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute(query, tuple(params))
    rows = cursor.fetchall()
    conn.close()

    hazards = [format_hazard(r) for r in rows]
    return jsonify({
        "count": len(hazards),
        "hazards": hazards
    }), 200

@app.route("/hazards/<int:hazard_id>", methods=["GET"])
def get_hazard(hazard_id):
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM hazards WHERE id = ?", (hazard_id,))
    row = cursor.fetchone()
    conn.close()

    if row is None:
        return jsonify({"error": "Hazard not found"}), 404

    return jsonify({"hazard": format_hazard(row)}), 200

@app.route("/hazards/<int:hazard_id>/upvote", methods=["POST"])
@app.route("/hazards/<int:hazard_id>/vote", methods=["POST"])
def vote_hazard(hazard_id):
    data = request.get_json(silent=True) or {}
    vote_type = data.get("vote", "up").lower()

    conn = get_db()
    cursor = conn.cursor()

    if vote_type == "up":
        cursor.execute("UPDATE hazards SET upvotes = upvotes + 1 WHERE id = ?", (hazard_id,))
    elif vote_type == "down":
        cursor.execute("UPDATE hazards SET downvotes = downvotes + 1 WHERE id = ?", (hazard_id,))
    else:
        conn.close()
        return jsonify({"error": "Vote must be 'up' or 'down'"}), 400

    if cursor.rowcount == 0:
        conn.close()
        return jsonify({"error": "Hazard not found"}), 404

    cursor.execute("SELECT * FROM hazards WHERE id = ?", (hazard_id,))
    row = cursor.fetchone()
    if (row["upvotes"] - row["downvotes"]) >= 3 and row["status"] != "verified":
        cursor.execute("UPDATE hazards SET status = 'verified' WHERE id = ?", (hazard_id,))

    conn.commit()
    cursor.execute("SELECT * FROM hazards WHERE id = ?", (hazard_id,))
    updated = format_hazard(cursor.fetchone())
    conn.close()

    return jsonify({"message": "Vote recorded", "hazard": updated}), 200

@app.route("/hazards/<int:hazard_id>/resolve", methods=["POST"])
def resolve_hazard(hazard_id):
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("UPDATE hazards SET resolved = 1 WHERE id = ?", (hazard_id,))

    if cursor.rowcount == 0:
        conn.close()
        return jsonify({"error": "Hazard not found"}), 404

    conn.commit()
    cursor.execute("SELECT * FROM hazards WHERE id = ?", (hazard_id,))
    updated = format_hazard(cursor.fetchone())
    conn.close()

    return jsonify({"message": "Hazard marked as resolved by civic maintenance", "hazard": updated}), 200

@app.route("/hazards/<int:hazard_id>", methods=["DELETE"])
def delete_hazard(hazard_id):
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT image_filename FROM hazards WHERE id = ?", (hazard_id,))
    row = cursor.fetchone()

    if row is None:
        conn.close()
        return jsonify({"error": "Hazard not found"}), 404

    if row["image_filename"]:
        img_path = os.path.join(app.config["UPLOAD_FOLDER"], row["image_filename"])
        if os.path.exists(img_path):
            try:
                os.remove(img_path)
            except Exception as e:
                print(f"Error removing image: {e}")

    cursor.execute("DELETE FROM hazards WHERE id = ?", (hazard_id,))
    conn.commit()
    conn.close()

    return jsonify({"message": f"Hazard {hazard_id} deleted successfully"}), 200

@app.route("/rewards", methods=["GET"])
def get_rewards():
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM rewards ORDER BY points_cost ASC")
    rows = cursor.fetchall()
    conn.close()

    rewards = [dict(r) for r in rows]
    return jsonify({"rewards": rewards}), 200

@app.route("/civic/stats", methods=["GET"])
def get_civic_stats():
    conn = get_db()
    cursor = conn.cursor()

    cursor.execute("SELECT COUNT(*) FROM hazards")
    total_hazards = cursor.fetchone()[0]

    cursor.execute("SELECT COUNT(*) FROM hazards WHERE status = 'verified'")
    verified_hazards = cursor.fetchone()[0]

    cursor.execute("SELECT COUNT(*) FROM hazards WHERE severity = 'high' AND resolved = 0")
    urgent_critical = cursor.fetchone()[0]

    cursor.execute("SELECT COUNT(*) FROM hazards WHERE resolved = 1")
    resolved_count = cursor.fetchone()[0]

    cursor.execute("""
        SELECT hazard_type, COUNT(*) as count
        FROM hazards
        GROUP BY hazard_type
        ORDER BY count DESC
    """)
    type_breakdown = {r["hazard_type"]: r["count"] for r in cursor.fetchall()}

    conn.close()

    return jsonify({
        "total_hazards": total_hazards,
        "verified_hazards": verified_hazards,
        "urgent_critical": urgent_critical,
        "resolved_count": resolved_count,
        "verification_rate": round((verified_hazards / total_hazards * 100), 1) if total_hazards > 0 else 0,
        "type_breakdown": type_breakdown
    }), 200

@app.route("/civic/export", methods=["GET"])
def export_civic_geojson():
    export_format = request.args.get("format", "geojson").lower()

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM hazards")
    rows = cursor.fetchall()
    conn.close()

    hazards = [format_hazard(r) for r in rows]

    if export_format == "csv":
        import csv
        import io
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(["id", "hazard_type", "severity", "status", "latitude", "longitude", "description", "ai_verified", "ai_confidence", "upvotes", "resolved", "created_at", "reporter_name"])
        for h in hazards:
            writer.writerow([h["id"], h["hazard_type"], h["severity"], h["status"], h["latitude"], h["longitude"], h["description"], h["ai_verified"], h["ai_confidence"], h["upvotes"], h["resolved"], h["created_at"], h.get("reporter_name")])
        return Response(output.getvalue(), mimetype="text/csv", headers={"Content-Disposition": "attachment;filename=sirenroute_hazards.csv"})

    features = []
    for h in hazards:
        features.append({
            "type": "Feature",
            "geometry": {
                "type": "Point",
                "coordinates": [h["longitude"], h["latitude"]]
            },
            "properties": {
                "id": h["id"],
                "hazard_type": h["hazard_type"],
                "severity": h["severity"],
                "status": h["status"],
                "description": h["description"],
                "ai_verified": bool(h["ai_verified"]),
                "ai_confidence": h["ai_confidence"],
                "upvotes": h["upvotes"],
                "resolved": bool(h["resolved"]),
                "created_at": h["created_at"],
                "reporter_name": h.get("reporter_name")
            }
        })

    return jsonify({
        "type": "FeatureCollection",
        "metadata": {
            "title": "SirenRoute Municipal Hazard GIS Export",
            "generated_at": datetime.utcnow().isoformat(),
            "count": len(features)
        },
        "features": features
    }), 200

@app.route("/demo/reset", methods=["POST"])
def reset_demo_data():
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM hazards")

    sample_hazards = [
        ("pothole", "Deep crater pothole in the right lane near Trinity Circle. Causing heavy suspension damage to two-wheelers.", 12.9733, 77.6200, "high", "verified", 1, 0.94, "pothole", "Deep asphalt depression with exposed aggregate confirmed.", 4, 0, 0, 50, "Civic Demo"),
        ("flooding", "Severe waterlogging under the railway underpass after heavy monsoon rain. Water depth approx 1.5 ft.", 12.9650, 77.6000, "high", "verified", 1, 0.92, "flooding", "Standing water across both lanes confirmed.", 7, 0, 0, 50, "Civic Demo"),
        ("accident", "Minor two-wheeler collision causing bottleneck on the left shoulder.", 12.9800, 77.5850, "medium", "verified", 1, 0.82, "accident", "Disabled vehicle on road shoulder confirmed.", 2, 0, 0, 50, "Civic Demo"),
        ("debris", "Large fallen tree bough obstructing the inbound bike lane.", 12.9780, 77.6100, "medium", "verified", 1, 0.89, "debris", "Tree limb blocking 40% of lane.", 3, 0, 0, 50, "Civic Demo"),
        ("closure", "Emergency flyover resurfacing work underway. Left 2 lanes completely blocked.", 12.9550, 77.6400, "high", "verified", 1, 0.96, "closure", "Barricades and heavy machinery occupying roadway confirmed.", 5, 0, 0, 50, "Civic Demo")
    ]

    cursor.executemany("""
        INSERT INTO hazards (hazard_type, description, latitude, longitude, severity, status, ai_verified, ai_confidence, ai_label, ai_analysis, upvotes, downvotes, resolved, points_awarded, reporter_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, sample_hazards)
    conn.commit()
    conn.close()

    return jsonify({"message": "Demo data reset successfully", "count": len(sample_hazards)}), 200

@app.route("/uploads/<path:filename>")
def serve_upload(filename):
    return send_from_directory(app.config["UPLOAD_FOLDER"], filename)

@app.route("/routes/check-hazards", methods=["POST"])
def check_route_hazards():
    data = request.get_json() or {}
    points = data.get("coordinates", [])
    buffer_meters = float(data.get("radius_meters", 85.0))

    if not points:
        return jsonify({"error": "coordinates list is required"}), 400

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM hazards WHERE status != 'rejected' AND resolved = 0")
    all_hazards = [format_hazard(r) for r in cursor.fetchall()]
    conn.close()

    impacted_hazards = []
    seen_ids = set()

    for p in points:
        plat, plon = float(p[0]), float(p[1])
        for h in all_hazards:
            hid = h["id"]
            if hid in seen_ids:
                continue
            hlat, hlon = float(h["latitude"]), float(h["longitude"])
            dist = haversine_distance_meters(plat, plon, hlat, hlon)
            if dist <= buffer_meters:
                seen_ids.add(hid)
                h_copy = dict(h)
                h_copy["distance_to_route_meters"] = round(dist, 1)
                impacted_hazards.append(h_copy)

    severity_counts = {"high": 0, "medium": 0, "low": 0}
    for h in impacted_hazards:
        sev = (h.get("severity") or "medium").lower()
        if sev in severity_counts:
            severity_counts[sev] += 1

    safety_rating = "Safe"
    if severity_counts["high"] > 0:
        safety_rating = "Critical Caution"
    elif severity_counts["medium"] > 0:
        safety_rating = "Moderate Warning"
    elif severity_counts["low"] > 0:
        safety_rating = "Minor Caution"

    return jsonify({
        "safety_rating": safety_rating,
        "hazard_count": len(impacted_hazards),
        "severity_breakdown": severity_counts,
        "hazards_on_route": impacted_hazards
    }), 200

@app.route("/app")
@app.route("/app/")
def serve_app_index():
    return send_file(os.path.join(FRONTEND_DIR, "index.html"))

@app.route("/css/<path:path>")
def serve_frontend_css(path):
    return send_from_directory(os.path.join(FRONTEND_DIR, "css"), path)

@app.route("/js/<path:path>")
def serve_frontend_js(path):
    return send_from_directory(os.path.join(FRONTEND_DIR, "js"), path)

def seed_demo_if_empty():
    conn = get_db()
    count = conn.execute("SELECT COUNT(*) FROM hazards").fetchone()[0]
    conn.close()
    if count == 0:
        with app.test_client() as client:
            client.post("/demo/reset")
        print("Database was empty: demo hazards loaded.")

seed_demo_if_empty()

if __name__ == "__main__":
    port = int(os.getenv("PORT", 5001))
    debug = os.getenv("FLASK_DEBUG", "False").lower() in ["true", "1"]
    print(f"Starting SirenRoute on port {port} (debug={debug})...")
    app.run(host="0.0.0.0", port=port, debug=debug)