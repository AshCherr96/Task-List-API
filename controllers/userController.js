require("dotenv").config();

const crypto = require("crypto");
const { randomUUID } = require("crypto");
const util = require("util");
const scrypt = util.promisify(crypto.scrypt);
const jwt = require("jsonwebtoken");
const prisma = require("../db/prisma");
const { userSchema } = require("../validation/userSchema");

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivedKey = await scrypt(password, salt, 64);
  return `${salt}:${derivedKey.toString("hex")}`;
}

const JWT_LIFETIME_MS = 60 * 60 * 1000;

const cookieFlags = (req) => {
  void req;
  const isProduction = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? "None" : "Strict",
  };
};

function setJwtCookie(req, res, user) {
  const payload = {
    id: user.id,
    csrfToken: randomUUID(),
    // Keep the user's role list in the signed JWT so later middleware can authorize RBAC checks.
    // Example format: "manager,editor". The roles are comma-delimited to match the DB field.
    ...(user.roles ? { roles: user.roles } : {}),
  };
  const token = jwt.sign(payload, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: "1h",
  });

  // The CSRF value is returned to the client, while the JWT remains HTTP-only.
  res.cookie("jwt", token, { ...cookieFlags(req), maxAge: JWT_LIFETIME_MS });
  return payload.csrfToken;
}

async function comparePassword(inputPassword, storedHash) {
  const [salt, keyHex] = storedHash.split(":");
  const derivedKey = await scrypt(inputPassword, salt, 64);
  const storedKey = Buffer.from(keyHex, "hex");

  if (storedKey.length !== derivedKey.length) return false;
  return crypto.timingSafeEqual(storedKey, derivedKey);
}

async function show(req, res, next) {
  const userId = parseInt(req.params.id, 10);
  
  if (Number.isNaN(userId) || userId < 1) {
    return res.status(400).json({ error: "Invalid user ID" });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        createdAt: true,
        Task: {
          where: { isCompleted: false },
          select: { 
            id: true, 
            title: true, 
            priority: true,
            createdAt: true 
          },
          orderBy: { createdAt: 'desc' },
          take: 5
        }
      }
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json(user);
  } catch (err) {
    return next(err);
  }
}

// User registration
async function register(req, res, next) {
  if (!req.body) req.body = {};

  let isPerson = false;
  if (req.body.recaptchaToken) {
    const token = req.body.recaptchaToken;
    delete req.body.recaptchaToken;

    if (!process.env.RECAPTCHA_SECRET) {
      console.error("RECAPTCHA_SECRET is not configured.");
      return res
        .status(500)
        .json({ message: "Registration verification is not configured." });
    }

    const params = new URLSearchParams();
    params.append("secret", process.env.RECAPTCHA_SECRET);
    params.append("response", token);
    params.append("remoteip", req.ip);
    try {
      const response = await fetch(
        "https://www.google.com/recaptcha/api/siteverify",
        {
          method: "POST",
          body: params.toString(),
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        },
      );

      if (!response.ok) {
        throw new Error(`Google returned HTTP ${response.status}`);
      }

      const data = await response.json();
      isPerson = data.success === true;
      if (!isPerson) {
        const errorCodes = Array.isArray(data["error-codes"])
          ? data["error-codes"].join(", ")
          : "no error codes";
        console.warn("reCAPTCHA verification rejected:", errorCodes);
      }
    } catch (err) {
      console.error("reCAPTCHA verification request failed:", err.message);
      return res
        .status(502)
        .json({ message: "Unable to verify reCAPTCHA right now. Please try again." });
    }
  } else if (
    process.env.NODE_ENV === "test" &&
    process.env.RECAPTCHA_BYPASS &&
    req.get("X-Recaptcha-Test") === process.env.RECAPTCHA_BYPASS
  ) {
    isPerson = true;
  }
  if (!isPerson) {
    return res
      .status(400)
      .json({ message: "Bot verification failed. Please complete the reCAPTCHA." });
  }

  // 1. Run Joi validation
  const { error, value } = userSchema.validate(req.body, {
    abortEarly: false,
    stripUnknown: true,
  });

  if (error) {
    return res.status(400).json({ message: error.message });
  }

  try {
    // 2. Hash the password using scrypt (matching your helper function)
    const hashedPassword = await hashPassword(value.password);
    const { email, name } = value;

    // 3. Use prisma.$transaction() to wrap user creation and task creation
    const result = await prisma.$transaction(async (tx) => {
      // Create user account using tx
      const newUser = await tx.user.create({
        data: { email, name, hashedPassword },
        select: { id: true, email: true, name: true, createdAt: true },
      });

      // Create 3 welcome tasks using createMany
      const welcomeTaskData = [
        { title: "Complete your profile", userId: newUser.id, priority: "medium" },
        { title: "Add your first task", userId: newUser.id, priority: "high" },
        { title: "Explore the app", userId: newUser.id, priority: "low" },
      ];
      await tx.task.createMany({ data: welcomeTaskData });

      // Fetch the created tasks to return them
      const welcomeTasks = await tx.task.findMany({
        where: {
          userId: newUser.id,
          title: { in: welcomeTaskData.map((t) => t.title) },
        },
        select: {
          id: true,
          title: true,
          isCompleted: true,
          userId: true,
          priority: true,
        },
      });

      return { user: newUser, welcomeTasks };
    });

    const csrfToken = setJwtCookie(req, res, result.user);

    // 5. Send success response with status 201
    return res.status(201).json({
      user: result.user,
      name: result.user.name,
      email: result.user.email,
      welcomeTasks: result.welcomeTasks,
      transactionStatus: "success",
      csrfToken,
    });
  } catch (err) {
    // Handle P2002 errors (duplicate email)
    if (err.code === "P2002") {
      return res.status(400).json({ error: "Email already registered" });
    } else {
      return next(err);
    }
  }
}

// User logon
async function logon(req, res, next) {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ message: "Email and password are required." });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      // We must select hashedPassword to verify it, but we can safely select specific public fields to return
      select: {
        id: true,
        name: true,
        email: true,
        roles: true,
        hashedPassword: true,
      },
    });

    if (!user) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const passwordMatch = await comparePassword(password, user.hashedPassword);
    if (!passwordMatch) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const csrfToken = setJwtCookie(req, res, user);
    return res.status(200).json({
      message: "Logged on successfully.",
      name: user.name,
      email: user.email,
      csrfToken,
    });
  } catch (err) {
    return next(err);
  }
}

// User logoff
const logoff = (req, res) => {
  res.clearCookie("jwt", cookieFlags(req));
  return res.sendStatus(200);
};

// Example helper or method logic for dynamic field selection
async function getTasksWithDynamicFields(req, res, next) {
 const userId = req.user?.id;
if (!userId) {
  return res.sendStatus(401);
}

  // Default fields if none or invalid fields are requested
  const allowedFields = ["id", "title", "isCompleted", "priority", "createdAt"];
  let selectFields = { id: true, title: true, isCompleted: true, priority: true, createdAt: true };

  // Check if a 'fields' query parameter was provided (e.g., ?fields=id,title,priority)
  if (req.query.fields) {
    const requestedFields = req.query.fields.split(",");
    selectFields = {}; // Reset default select
    
    for (const field of requestedFields) {
      const trimmedField = field.trim();
      if (allowedFields.includes(trimmedField)) {
        selectFields[trimmedField] = true;
      }
    }

    // Fallback if no valid fields matched
    if (Object.keys(selectFields).length === 0) {
      selectFields = { id: true, title: true };
    }
  }

  try {
    const tasks = await prisma.task.findMany({
      where: { userId },
      select: selectFields,
      orderBy: { createdAt: "desc" },
    });

    return res.status(200).json(tasks);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  register,
  logon,
  logoff,
  show,
  getTasksWithDynamicFields,
};
