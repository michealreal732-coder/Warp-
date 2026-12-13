import { config } from "dotenv";

// Tests import the real routers, which read DATABASE_URL at module load. Load
// the app's own .env so the suite runs against the same dev database the app
// uses, instead of failing on a missing variable.
config({ path: ".env" });
