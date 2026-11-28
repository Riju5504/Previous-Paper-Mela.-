require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
const multer = require("multer");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { GridFSBucket, ObjectId } = require("mongodb");

const app = express();
app.set("trust proxy", 1); // CHANGED: correct client IP behind Render's proxy

const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI;

// Admin environment variables
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_PASSWORD2 = process.env.ADMIN_PASSWORD2 || "";
const OTP_SECRET = process.env.OTP_SECRET || "";
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";

// Security middleware
app.use(helmet({ crossOriginResourcePolicy: false }));

app.use(
    cors({
        origin: "*",
        methods: ["GET", "POST", "PATCH", "DELETE"],
        allowedHeaders: ["Content-Type", "Authorization"]
    })
);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// GridFS
let gridFSBucket = null;

// Multer: memory upload, max 20MB PDF
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype === "application/pdf") {
            cb(null, true);
        } else {
            cb(new Error("Only PDF files are allowed."));
        }
    }
});

// MongoDB connection
if (!MONGODB_URI) {
    console.error("MONGODB_URI is missing.");
    process.exit(1);
}

mongoose
    .connect(MONGODB_URI)
    .then(() => {
        console.log("MongoDB connected successfully.");

        gridFSBucket = new GridFSBucket(mongoose.connection.db, {
            bucketName: "papers"
        });

        console.log("MongoDB GridFS is ready.");

        // CHANGED: add missing paper records for PDFs already stored in GridFS
        syncPapersFromGridFS();
    })
    .catch((error) => {
        console.error("MongoDB connection failed:", error.message);
        process.exit(1);
    });

/* ==============================
   SYNC: GridFS PDFs -> papers records (add-only, never deletes)
============================== */

async function syncPapersFromGridFS() {
    try {
        const files = await mongoose.connection.db
            .collection("papers.files")
            .find({ "metadata.semester": { $exists: true } })
            .toArray();

        const existing = new Set(
            (await Paper.find({}, "fileId").lean()).map((p) => String(p.fileId))
        );

        let added = 0;

        for (const f of files) {
            if (existing.has(String(f._id))) continue;

            const m = f.metadata || {};

            try {
                await Paper.create({
                    semester: Number(m.semester),
                    subject: String(m.subject || "").trim(),
                    year: Number(m.year),
                    fileName:
                        String(f.filename || "").replace(/^\d+-/, "") ||
                        "paper.pdf",
                    fileId: f._id,
                    filePath: `/api/papers/file/${f._id}`,
                    type: m.type === "live" ? "live" : "previous"
                });
                added++;
            } catch (err) {
                console.error("Sync skipped file", String(f._id), err.message);
            }
        }

        console.log(`Papers sync done. Added ${added} missing record(s).`);
    } catch (error) {
        console.error("Papers sync failed:", error.message);
    }
}

// Temporary OTP & session stores (cleared when server restarts)
const otpStore = new Map();
const adminSessions = new Map();

// Gmail transporter
const mailTransporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: {
        user: SMTP_USER,
        pass: SMTP_PASS
    }
});

// Hash helper for OTP
function hashOTP(otp) {
    return crypto.createHmac("sha256", OTP_SECRET).update(otp).digest("hex");
}

// Compare hashes safely
function safeCompare(a, b) {
    const bufferA = Buffer.from(String(a));
    const bufferB = Buffer.from(String(b));

    if (bufferA.length !== bufferB.length) {
        return false;
    }

    return crypto.timingSafeEqual(bufferA, bufferB);
}

// Admin token helper
function createAdminToken() {
    return crypto.randomBytes(32).toString("hex");
}

// Middleware: verify admin bearer token
function requireAdmin(req, res, next) {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";

    const session = adminSessions.get(token);

    if (!session || session.expiresAt < Date.now()) {
        if (token) adminSessions.delete(token);

        return res.status(401).json({
            success: false,
            message: "Admin authentication expired. Please login again."
        });
    }

    next();
}

// Check required security settings
function securityConfigured() {
    return Boolean(
        ADMIN_EMAIL &&
        ADMIN_PASSWORD &&
        ADMIN_PASSWORD2 &&
        OTP_SECRET &&
        SMTP_USER &&
        SMTP_PASS
    );
}

/* ==============================
   ADMIN LOGIN & OTP SYSTEM
============================== */

// Login rate limiter (per IP)
const loginRate = new Map();

function checkLoginRate(ip) {
    const now = Date.now();
    const entry = loginRate.get(ip);

    if (!entry) {
        loginRate.set(ip, {
            count: 1,
            firstAttempt: now,
            blockedUntil: 0
        });
        return true;
    }

    if (entry.blockedUntil > now) {
        return false;
    }

    if (now - entry.firstAttempt > 15 * 60 * 1000) {
        entry.count = 1;
        entry.firstAttempt = now;
        entry.blockedUntil = 0;
        return true;
    }

    entry.count++;

    if (entry.count > 8) {
        entry.blockedUntil = now + 15 * 60 * 1000;
        return false;
    }

    return true;
}

// Admin login: email + 2 passwords, then send OTP
app.post("/api/admin/login", async (req, res) => {
    try {
        const ip = req.ip || req.socket.remoteAddress;

        if (!checkLoginRate(ip)) {
            return res.status(429).json({
                success: false,
                message: "Too many login attempts. Try again after 15 minutes."
            });
        }

        if (!securityConfigured()) {
            return res.status(500).json({
                success: false,
                message: "Admin security settings are not configured on the server."
            });
        }

        const email = String(req.body.email || "").trim().toLowerCase();
        const password = String(req.body.password || "");
        const securityPassword = String(req.body.securityPassword || "");

        const validEmail = safeCompare(email, ADMIN_EMAIL);
        const validPassword = safeCompare(password, ADMIN_PASSWORD);
        const validPassword2 = safeCompare(securityPassword, ADMIN_PASSWORD2);

        if (!validEmail || !validPassword || !validPassword2) {
            return res.status(401).json({
                success: false,
                message: "Invalid admin credentials."
            });
        }

        // Generate 6-digit OTP
        const otp = crypto.randomInt(100000, 1000000).toString();

        otpStore.set(email, {
            otpHash: hashOTP(otp),
            expiresAt: Date.now() + 5 * 60 * 1000,
            attempts: 0
        });

        // Send OTP through email
        await mailTransporter.sendMail({
            from: `"Previous Paper Mela Admin" <${SMTP_USER}>`,
            to: ADMIN_EMAIL,
            subject: "Previous Paper Mela - Admin Verification OTP",
            text: `Your admin verification OTP is ${otp}. It expires in 5 minutes.`,
            html: `
                <div style="font-family:Arial,sans-serif;padding:20px">
                    <h2>Previous Paper Mela</h2>
                    <p>Your admin verification code is:</p>
                    <h1 style="letter-spacing:6px">${otp}</h1>
                    <p>This OTP expires in 5 minutes.</p>
                    <p>If you did not request this login, ignore this email.</p>
                </div>
            `
        });

        return res.json({
            success: true,
            message: "OTP sent to your registered admin email."
        });

    } catch (error) {
        console.error("Admin login error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to send OTP. Check email server configuration."
        });
    }
});

// Verify OTP and create admin session
app.post("/api/admin/verify-otp", (req, res) => {
    try {
        const email = String(req.body.email || "").trim().toLowerCase();
        const otp = String(req.body.otp || "").trim();

        const record = otpStore.get(email);

        if (!record) {
            return res.status(401).json({
                success: false,
                message: "OTP not found. Please login again."
            });
        }

        if (record.expiresAt < Date.now()) {
            otpStore.delete(email);

            return res.status(401).json({
                success: false,
                message: "OTP expired. Please request a new OTP."
            });
        }

        if (record.attempts >= 5) {
            otpStore.delete(email);

            return res.status(429).json({
                success: false,
                message: "Maximum OTP attempts reached. Please login again."
            });
        }

        record.attempts++;

        if (!/^\d{6}$/.test(otp) || !safeCompare(hashOTP(otp), record.otpHash)) {
            if (record.attempts >= 5) {
                otpStore.delete(email);
            }

            return res.status(401).json({
                success: false,
                message: "Incorrect OTP."
            });
        }

        // OTP used once
        otpStore.delete(email);

        // Create session token
        const token = createAdminToken();

        adminSessions.set(token, {
            email,
            expiresAt: Date.now() + 2 * 60 * 60 * 1000
        });

        return res.json({
            success: true,
            message: "Admin login successful.",
            token,
            expiresIn: 7200
        });

    } catch (error) {
        console.error("OTP verification error:", error.message);

        return res.status(500).json({
            success: false,
            message: "OTP verification failed."
        });
    }
});

// Admin logout
app.post("/api/admin/logout", requireAdmin, (req, res) => {
    const token = req.headers.authorization.slice(7);
    adminSessions.delete(token);

    return res.json({
        success: true,
        message: "Admin logged out."
    });
});

/* ==============================
   PROTECTED PAPER UPLOAD
============================== */

app.post(
    "/api/papers/upload",
    requireAdmin,
    upload.single("file"),
    async (req, res) => {
        try {
            if (!gridFSBucket) {
                return res.status(503).json({
                    success: false,
                    message: "File storage is not ready."
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: "Please select a PDF file."
                });
            }

            const semester = Number(req.body.semester);
            const subject = String(req.body.subject || "").trim();
            const year = Number(req.body.year);
            const type = String(req.body.type || "previous");

            if (![1, 2, 3, 4].includes(semester)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid semester."
                });
            }

            if (!subject || subject.length > 150) {
                return res.status(400).json({
                    success: false,
                    message: "Please enter a valid subject name."
                });
            }

            const currentYear = new Date().getFullYear();

            if (
                !Number.isInteger(year) ||
                year < 2000 ||
                year > currentYear + 1
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid paper year."
                });
            }

            if (!["previous", "live"].includes(type)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid paper type."
                });
            }

            const originalName = path.basename(req.file.originalname);
            const fileName = `${Date.now()}-${originalName}`;
            const fileId = new ObjectId();

            const stream = gridFSBucket.openUploadStream(fileName, {
                id: fileId,
                contentType: "application/pdf",
                metadata: {
                    semester,
                    subject,
                    year,
                    type
                }
            });

            stream.on("error", (error) => {
                console.error("PDF storage error:", error);

                return res.status(500).json({
                    success: false,
                    message: "PDF upload failed."
                });
            });

            stream.on("finish", async () => {
                try {
                    const paper = await Paper.create({
                        semester,
                        subject,
                        year,
                        fileName: originalName,
                        fileId: fileId,
                        filePath: `/api/papers/file/${fileId}`,
                        type
                    });

                    return res.status(201).json({
                        success: true,
                        message: "Paper uploaded successfully.",
                        paper
                    });

                } catch (error) {
                    console.error("Paper metadata error:", error);

                    // Remove uploaded file if metadata saving fails
                    gridFSBucket.delete(fileId).catch(() => {});

                    return res.status(500).json({
                        success: false,
                        message: "PDF uploaded but metadata saving failed."
                    });
                }
            });

            stream.end(req.file.buffer);

        } catch (error) {
            console.error("Paper upload error:", error);

            return res.status(500).json({
                success: false,
                message: "Paper upload failed."
            });
        }
    }
);

/* ==============================
   MONGODB SCHEMAS
============================== */

// Paper Schema
const paperSchema = new mongoose.Schema(
    {
        semester: {
            type: Number,
            required: true,
            min: 1,
            max: 4
        },
        subject: {
            type: String,
            required: true,
            trim: true
        },
        year: {
            type: Number,
            required: true
        },
        fileName: {
            type: String,
            required: true
        },
        fileId: {
            type: mongoose.Schema.Types.ObjectId,
            required: true
        },
        filePath: {
            type: String,
            required: true
        },
        type: {
            type: String,
            enum: ["previous", "live"],
            default: "previous"
        }
    },
    { timestamps: true }
);

const Paper = mongoose.model("Paper", paperSchema, "papers");

// Download Activity Schema
const downloadActivitySchema = new mongoose.Schema(
    {
        userName: {
            type: String,
            required: true
        },
        email: {
            type: String,
            required: true,
            lowercase: true
        },
        sessionId: {
            type: String,
            required: true,
            index: true
        },
        semester: {
            type: Number,
            required: true
        },
        paperId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Paper",
            required: true
        },
        downloadedAt: {
            type: Date,
            default: Date.now
        }
    },
    { timestamps: true }
);

const DownloadActivity = mongoose.model(
    "DownloadActivity",
    downloadActivitySchema
);

/* ==============================
   EDIT PAPER
============================== */

app.patch("/api/papers/:id", requireAdmin, async (req, res) => {
    try {
        const { semester, subject, year, type } = req.body;

        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid paper ID."
            });
        }

        if (![1, 2, 3, 4].includes(Number(semester))) {
            return res.status(400).json({
                success: false,
                message: "Invalid semester."
            });
        }

        if (
            !subject ||
            !String(subject).trim() ||
            String(subject).trim().length > 150
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid subject name."
            });
        }

        const currentYear = new Date().getFullYear();

        if (
            !Number.isInteger(Number(year)) ||
            Number(year) < 2000 ||
            Number(year) > currentYear + 1
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid paper year."
            });
        }

        if (!["previous", "live"].includes(type)) {
            return res.status(400).json({
                success: false,
                message: "Invalid paper type."
            });
        }

        const updatedPaper = await Paper.findByIdAndUpdate(
            req.params.id,
            {
                semester: Number(semester),
                subject: String(subject).trim(),
                year: Number(year),
                type
            },
            {
                new: true,
                runValidators: true
            }
        );

        if (!updatedPaper) {
            return res.status(404).json({
                success: false,
                message: "Paper not found."
            });
        }

        return res.json({
            success: true,
            message: "Paper updated successfully.",
            paper: updatedPaper
        });

    } catch (error) {
        console.error("Edit paper error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to update paper."
        });
    }
});

/* ==============================
   DELETE PAPER + PDF
============================== */

app.delete("/api/papers/:id", requireAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid paper ID."
            });
        }

        if (!gridFSBucket) {
            return res.status(503).json({
                success: false,
                message: "File storage is not ready."
            });
        }

        const paper = await Paper.findById(req.params.id);

        if (!paper) {
            return res.status(404).json({
                success: false,
                message: "Paper not found."
            });
        }

        // Delete PDF from GridFS
        if (paper.fileId) {
            await gridFSBucket.delete(paper.fileId);
        }

        // Delete paper metadata
        await Paper.findByIdAndDelete(req.params.id);

        return res.json({
            success: true,
            message: "Paper and PDF deleted successfully."
        });

    } catch (error) {
        console.error("Delete paper error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to delete paper."
        });
    }
});

/* ==============================
   HEALTH CHECK
============================== */

app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "Previous Paper Mela backend is running."
    });
});

/* ==============================
   PDF FILE VIEW / DOWNLOAD
============================== */

app.get("/api/papers/file/:fileId", async (req, res) => {
    try {
        if (!gridFSBucket) {
            return res.status(503).json({
                success: false,
                message: "File storage is not ready."
            });
        }

        if (!ObjectId.isValid(req.params.fileId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid file ID."
            });
        }

        const fileId = new ObjectId(req.params.fileId);

        const files = await mongoose.connection.db
            .collection("papers.files")
            .find({ _id: fileId })
            .toArray();

        if (!files || files.length === 0) {
            return res.status(404).json({
                success: false,
                message: "PDF not found."
            });
        }

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
            "Content-Disposition",
            `inline; filename="${files[0].filename}"`
        );

        const downloadStream = gridFSBucket.openDownloadStream(fileId);

        downloadStream.on("error", (error) => {
            console.error("PDF stream error:", error);

            if (!res.headersSent) {
                res.status(404).json({
                    success: false,
                    message: "Unable to read PDF file."
                });
            }
        });

        downloadStream.pipe(res);

    } catch (error) {
        console.error("PDF retrieval error:", error);

        if (!res.headersSent) {
            res.status(500).json({
                success: false,
                message: "Unable to retrieve PDF."
            });
        }
    }
});

/* ==============================
   GET ALL PAPERS
============================== */

app.get("/api/papers", async (req, res) => {
    try {
        const papers = await Paper.find().sort({
            semester: 1,
            year: -1,
            subject: 1
        });

        res.json({
            success: true,
            count: papers.length,
            papers
        });

    } catch (error) {
        console.error("Get papers error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch papers."
        });
    }
});

/* ==============================
   GET PAPERS BY SEMESTER
============================== */

app.get("/api/papers/semester/:semester", async (req, res) => {
    try {
        const semester = Number(req.params.semester);

        if (![1, 2, 3, 4].includes(semester)) {
            return res.status(400).json({
                success: false,
                message: "Invalid semester number."
            });
        }

        const papers = await Paper.find({ semester }).sort({
            year: -1,
            subject: 1
        });

        res.json({
            success: true,
            semester,
            count: papers.length,
            papers
        });

    } catch (error) {
        console.error("Semester papers error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch semester papers."
        });
    }
});

/* ==============================
   GET SINGLE PAPER
============================== */

app.get("/api/papers/:id", async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid paper ID."
            });
        }

        const paper = await Paper.findById(req.params.id);

        if (!paper) {
            return res.status(404).json({
                success: false,
                message: "Paper not found."
            });
        }

        res.json({
            success: true,
            paper
        });

    } catch (error) {
        console.error("Single paper error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch paper."
        });
    }
});

/* ==============================
   LOG PAPER DOWNLOAD ACTIVITY
============================== */

app.post("/api/downloads/log", async (req, res) => {
    try {
        const { userName, email, sessionId, semester, paperId } = req.body;

        if (!userName || !email || !sessionId || !semester || !paperId) {
            return res.status(400).json({
                success: false,
                message: "Missing required download information."
            });
        }

        if (!mongoose.Types.ObjectId.isValid(paperId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid paper ID."
            });
        }

        const activity = await DownloadActivity.create({
            userName,
            email,
            sessionId,
            semester: Number(semester),
            paperId
        });

        res.status(201).json({
            success: true,
            message: "Download activity recorded.",
            activity
        });

    } catch (error) {
        console.error("Download logging error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to log download."
        });
    }
});

/* ==============================
   GET DOWNLOADS BY SESSION
============================== */

app.get("/api/downloads/session/:sessionId", async (req, res) => {
    try {
        const activities = await DownloadActivity.find({
            sessionId: req.params.sessionId
        }).sort({ downloadedAt: 1 });

        res.json({
            success: true,
            count: activities.length,
            activities
        });

    } catch (error) {
        console.error("Session download error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch download activity."
        });
    }
});

/* ==============================
   ERROR HANDLER
============================== */

app.use((err, req, res, next) => {
    console.error("Server error:", err.message);

    if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(400).json({
                success: false,
                message: "PDF size must be less than 20MB."
            });
        }
    }

    res.status(400).json({
        success: false,
        message: err.message || "Something went wrong."
    });
});

/* ==============================
   START SERVER
============================== */

app.listen(PORT, () => {
    console.log(`Previous Paper Mela server running on port ${PORT}`);
});