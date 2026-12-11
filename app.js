const createError = require("http-errors");
const express = require("express");
const path = require("path");
const cookieParser = require("cookie-parser");
const logger = require("morgan");
const mongoose = require("mongoose");
require("dotenv").config();
const cors = require("cors");
const User = require("./models/user");
const bcrypt = require("bcryptjs");
const session = require("express-session");
const MongoStore = require("connect-mongo");
const passport = require("passport");
const authModule = require("./authModule");
const crypto = require("crypto");
const authenticateUser = require("./routes/api/authenticateUser");

const app = express();

// ===============[ CORS Options ]=============== //
// app.use(cors());
const allowedOrigins = [
  "https://mc-schematic-manager.vercel.app",
  "https://mc-schematic-manager-rework.vercel.app",
  "http://localhost:5173",
  "http://localhost:5174",
];

const corsOptions = {
  exposedHeaders: ['X-Schematic-Retrieval-Receipt', 'Retry-After'],
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
};
app.use(cors(corsOptions));
// ===============[ \CORS Options ]=============== //

// view engine setup
app.set("views", path.join(__dirname, "views"));
app.set("view engine", "jade");

app.use(logger("dev"));
// Three bounded preview images need more room than the default JSON limit.
app.use('/schematics/generate-metadata', express.json({ limit: '4mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

// ===============[ MongoDB connection ]=============== //
const conn_string = process.env.DATABASE_URL;
const dns = require("node:dns");
dns.setServers(["1.1.1.1", "8.8.8.8"]);

async function connectDB() {
  try {
    await mongoose.connect(conn_string);
    await require('./utils/schematicHash').assertHashReady(mongoose.connection.db);
    await require('./utils/studioTags').assertTagsReady(mongoose.connection.db);
    app.locals.personalSchematics = await require('./utils/schematicPersonalReadiness')
      .initializePersonalState(mongoose.connection.db);
    app.locals.projectCatalog = await require('./utils/projectReadiness')
      .initializeProjectCatalog(mongoose.connection.db);
    console.log("> Connected to DB");
  } catch (err) {
    console.error("mongo connection error", err);
    process.exit(1);
  }
}

app.locals.databaseReady = connectDB();

// ===============[ \MongoDB connection ]=============== //

async function addUserOnStartup(username, plainPassword) {
  try {
    const existingUser = await User.findOne({ username });

    if (!existingUser) {
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(plainPassword, salt);

      const newUser = new User({
        username,
        password: hashedPassword,
        session_id: "test_session_id",
      });

      await newUser.save();
      console.log("User created");
    } else {
      console.log("User already exists");
    }
  } catch (error) {
    console.error("Error creating user:", error);
  } finally {
    await mongoose.connection.close();
  }
}

// Example usage
// addUserOnStartup('Helvos', 'jajesamcarsveta2');

app.use(
  session({
    secret: crypto.randomBytes(64).toString("hex"),
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({
      mongoUrl: process.env.DATABASE_URL,
      ttl: 365 * 24 * 60 * 60 * 1000,
    }),
  }),
);

// =====================[ PASSPORT/JWT AUTHENTICATION ]=====================
authModule.initializePassport(app);
// =====================[ \PASSPORT/JWT AUTHENTICATION ]=====================

// =====================[ ROUTES ]=====================
// ===== AUTH ROUTES (UNPROTECTED - before authenticateUser middleware) =====
const authRouter = require("./routers/auth_router");
app.use("/auth", authRouter);

// ===== PROTECTED ROUTES =====
app.use(authenticateUser);

app.use('/platform', require('./routers/platform_router'));
app.use('/projects', require('./routers/projects_router'));
app.use('/tags', require('./routers/tags_router'));
app.use('/collections', require('./routers/collections_router'));

const schematicsRouter = require("./routers/schematics_router");
app.use("/schematics", schematicsRouter);

const validateSession = require("./routes/api/validateSession");
app.use("/validate-session", validateSession);

const updateProfile = require("./routes/api/updateProfile");
app.use("/update-profile", updateProfile);

const getUserData = require("./routes/api/getUserData");
app.use("/get-user-data", getUserData);

const getAllStudioUsers = require("./routes/api/getAllStudioUsers");
app.use("/get-all-studio-users", getAllStudioUsers);

const updateStudioUsers = require("./routes/api/updateStudioUsers");
app.use("/update-studio-users", updateStudioUsers);

const removeStudioUser = require("./routes/api/removeStudioUser");
app.use("/remove-studio-user", removeStudioUser);

const getStudioOwnerData = require("./routes/api/getStudioOwnerData");
app.use("/get-studio-owner-data", getStudioOwnerData);

// COLLECTIONS
const createCollection = require("./routes/api/collection/createCollection");
app.use("/add-new-collection", createCollection);

const getCollections = require("./routes/api/collection/getCollections");
app.use("/get-collections", getCollections);

// SINGLE COLLECTION
const getCollectionById = require("./routes/api/collection/getCollection");
app.use(`/get-collection/`, getCollectionById);

const updateCollection = require("./routes/api/collection/updateCollection");
app.use(`/update-collection/`, updateCollection);

const removeCollection = require("./routes/api/collection/removeCollection");
app.use(`/remove-collection/`, removeCollection);

const uploadSchematicToCollection = require("./routes/api/collection/uploadSchematicToCollection");
app.use(`/upload-schematic-to-collection/`, uploadSchematicToCollection);

const removeSchematicFromCollection = require("./routes/api/collection/removeSchematicFromCollection");
app.use(`/remove-schematic-from-collection/`, removeSchematicFromCollection);

const getCollectionsList = require("./routes/api/collection/getCollectionsList");
app.use(`/get-collections-list/`, getCollectionsList);

const openAIRouter = require("./routers/openAI_router");
app.use("/openai", openAIRouter);

const addSchematicsToCollection = require("./routes/api/collection/addSchematicsToCollection");
app.use("/add-schematics-to-collection/", addSchematicsToCollection);

// =====================[ \ROUTES ]=====================

// =====================[ ERROR HANDLERS ]=====================
// catch 404 and forward to error handler
app.use(function (req, res, next) {
  next(createError(404));
});

// error handler
app.use(function (err, req, res, next) {
  const status = err.status || 500;
  const isDev = req.app.get("env") === "development";

  res.status(status).json({
    message: err.message,
    ...(isDev && { stack: err.stack }),
  });
});
// =====================[ \ERROR HANDLERS ]=====================

module.exports = app;
