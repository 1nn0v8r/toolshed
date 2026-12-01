// @ts-check

/**
 * Curated lists of high-frequency legitimate packages per ecosystem.
 * Used strictly offline for typosquatting and AI-affix detection.
 */

export const POPULAR_NPM = [
  "react", "react-dom", "react-router", "react-router-dom", "preact", "next", "nuxt", "vue",
  "svelte", "angular", "solid-js", "astro", "remix", "gatsby", "vite", "vitest", "webpack",
  "esbuild", "rollup", "parcel", "turbo", "turborepo", "tsup", "tsx", "typescript", "ts-node",
  "eslint", "prettier", "stylelint", "biome", "husky", "lint-staged", "commitlint",
  "jest", "mocha", "chai", "sinon", "ava", "playwright", "puppeteer", "cypress", "supertest",
  "express", "fastify", "koa", "hono", "elysia", "nestjs", "polka", "restify", "cors", "helmet",
  "compression", "morgan", "multer", "cookie-parser", "body-parser", "express-rate-limit",
  "lodash", "lodash-es", "underscore", "ramda", "immer", "rxjs", "date-fns", "dayjs", "moment",
  "luxon", "ms", "uuid", "nanoid", "ulid", "cuid", "crypto-js", "bcryptjs", "bcrypt", "argon2",
  "jsonwebtoken", "jose", "passport", "oauth4webapi", "zod", "yup", "joi", "valibot", "ajv",
  "axios", "node-fetch", "undici", "got", "ky", "cross-fetch", "superagent", "ws", "socket.io",
  "chalk", "kleur", "picocolors", "ora", "cli-table3", "commander", "yargs", "cac", "meow",
  "inquirer", "prompts", "enquirer", "execa", "cross-env", "dotenv", "dotenv-expand",
  "glob", "fast-glob", "globby", "picomatch", "minimatch", "micromatch", "chokidar", "rimraf",
  "fs-extra", "graceful-fs", "mkdirp", "semver", "tar", "jszip", "archiver", "adm-zip",
  "yaml", "js-yaml", "toml", "smol-toml", "ini", "csv-parse", "papaparse", "marked", "markdown-it",
  "cheerio", "jsdom", "linkedom", "sharp", "jimp", "canvas", "pdfkit", "puppeteer-core",
  "prisma", "drizzle-orm", "typeorm", "sequelize", "knex", "mongoose", "pg", "mysql2", "sqlite3",
  "better-sqlite3", "redis", "ioredis", "bullmq", "kafkajs", "amqplib", "nodemailer", "resend",
  "stripe", "openai", "anthropic", "langchain", "ai", "ollama", "tiktoken", "winston", "pino",
  "debug", "loglevel", "sentry", "prom-client", "graphql", "apollo-server", "trpc", "swr",
  "tailwindcss", "postcss", "autoprefixer", "clsx", "classnames", "tailwind-merge", "lucide-react",
  "framer-motion", "zustand", "redux", "mobx", "recoil", "jotai", "tanstack", "query-string",
  "qs", "form-data", "mime", "mime-types", "iconv-lite", "lru-cache", "p-limit", "p-queue",
  "async", "bluebird", "eventsource", "formidable", "busboy", "rate-limiter-flexible",
  "@types/node", "@types/react", "@types/react-dom", "@types/express", "@types/lodash",
  "@types/jest", "@types/mocha", "@types/cors", "@types/uuid", "@types/jsonwebtoken",
  "@babel/core", "@babel/preset-env", "@babel/preset-typescript", "@babel/preset-react",
  "@eslint/js", "@typescript-eslint/parser", "@typescript-eslint/eslint-plugin",
  "@tanstack/react-query", "@tanstack/react-table", "@trpc/server", "@trpc/client",
  "@prisma/client", "@modelcontextprotocol/sdk", "@anthropic-ai/sdk", "@google/genai",
  "@aws-sdk/client-s3", "@azure/identity", "@supabase/supabase-js", "@playwright/test",
  "@testing-library/react", "@testing-library/jest-dom", "@vitejs/plugin-react",
];

export const POPULAR_PYPI = [
  "requests", "urllib3", "httpx", "aiohttp", "websockets", "certifi", "charset-normalizer",
  "idna", "numpy", "pandas", "scipy", "scikit-learn", "matplotlib", "seaborn", "plotly",
  "polars", "pyarrow", "duckdb", "torch", "torchvision", "tensorflow", "keras", "jax",
  "transformers", "accelerate", "datasets", "tokenizers", "safetensors", "huggingface-hub",
  "openai", "anthropic", "google-genai", "langchain", "langchain-core", "langchain-community",
  "langgraph", "llamaindex", "litellm", "tiktoken", "mcp", "fastmcp",
  "fastapi", "starlette", "uvicorn", "gunicorn", "hypercorn", "pydantic", "pydantic-settings",
  "flask", "werkzeug", "jinja2", "django", "djangorestframework", "celery", "dramatiq",
  "sqlalchemy", "alembic", "psycopg", "psycopg2", "psycopg2-binary", "pymysql", "asyncpg",
  "aiosqlite", "pymongo", "redis", "boto3", "botocore", "google-cloud-storage", "azure-storage-blob",
  "pytest", "pytest-asyncio", "pytest-cov", "pytest-mock", "coverage", "hypothesis", "tox", "nox",
  "ruff", "black", "isort", "flake8", "mypy", "pyright", "pylint", "bandit", "pre-commit",
  "click", "typer", "rich", "tqdm", "colorama", "loguru", "structlog", "sentry-sdk",
  "python-dotenv", "pyyaml", "toml", "tomli", "orjson", "ujson", "msgpack", "protobuf", "grpcio",
  "cryptography", "pyjwt", "python-jose", "passlib", "bcrypt", "argon2-cffi", "authlib",
  "pillow", "opencv-python", "pypdf", "pymupdf", "beautifulsoup4", "lxml", "scrapy", "playwright",
  "selenium", "pandas-stubs", "types-requests", "setuptools", "wheel", "pip", "uv", "poetry",
  "packaging", "attrs", "cattrs", "tenacity", "cachetools", "aiofiles", "watchfiles", "psutil",
  "paramiko", "fabric", "docker", "kubernetes", "stripe", "twilio", "sendgrid", "marshmallow",
];

export const POPULAR_CARGO = [
  "serde", "serde_json", "serde_yaml", "tokio", "async-trait", "futures", "reqwest", "hyper",
  "axum", "actix-web", "warp", "rocket", "tonic", "tower", "tower-http", "clap", "structopt",
  "anyhow", "thiserror", "eyre", "color-eyre", "tracing", "tracing-subscriber", "log", "env_logger",
  "regex", "lazy_static", "once_cell", "chrono", "time", "uuid", "rand", "sha2", "hmac", "aes-gcm",
  "base64", "hex", "url", "http", "bytes", "dashmap", "parking_lot", "crossbeam", "rayon",
  "itertools", "nom", "pest", "winnow", "toml", "csv", "walkdir", "glob", "tempfile", "dirs",
  "sqlx", "diesel", "sea-orm", "rusqlite", "redis", "deadpool", "bb8", "indicatif", "colored",
  "owo-colors", "dialoguer", "crossterm", "ratatui", "criterion", "proptest", "mockall", "wiremock",
  "dotenvy", "config", "validator", "utoipa", "jsonwebtoken", "argon2", "bindgen", "cc",
];

const POPULAR_BY_ECO = {
  npm: POPULAR_NPM,
  pypi: POPULAR_PYPI,
  cargo: POPULAR_CARGO,
};

/**
 * Normalize a package name according to ecosystem rules.
 * PyPI (PEP 503) treats `-`, `_`, `.` runs as `-` and is case-insensitive.
 * npm and cargo preserve `-` vs `_` distinctions.
 * @param {string} name
 * @param {"npm" | "pypi" | "cargo" | "go"} ecosystem
 * @returns {string}
 */
export function normalizePackageName(name, ecosystem) {
  const lower = name.trim().toLowerCase();
  if (ecosystem === "pypi") {
    return lower.replace(/[-_.]+/g, "-");
  }
  return lower;
}

/** @type {Record<string, Set<string>>} */
const NORMALIZED_POPULAR_SETS = {
  npm: new Set(POPULAR_NPM.map((n) => normalizePackageName(n, "npm"))),
  pypi: new Set(POPULAR_PYPI.map((n) => normalizePackageName(n, "pypi"))),
  cargo: new Set(POPULAR_CARGO.map((n) => normalizePackageName(n, "cargo"))),
};

const AI_SUFFIXES = [
  "-js", "-py", "-ts", "-node", "-sdk", "-pro", "-plus", "-next", "-client",
  "-utils", "-helper", "-helpers", "-wrapper", "-lib", "-official", "-core",
];

const AI_PREFIXES = ["py-", "node-", "python-", "js-", "ts-"];

/**
 * Optimal string alignment (restricted Damerau-Levenshtein) distance.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function damerauLevenshtein(a, b) {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;

  /** @type {number[][]} */
  const dp = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[la][lb];
}

/**
 * Split an npm package name into optional scope and base name.
 * @param {string} name
 * @returns {{ scope: string | null, base: string }}
 */
function splitScope(name) {
  if (name.startsWith("@") && name.includes("/")) {
    const slash = name.indexOf("/");
    return { scope: name.slice(0, slash), base: name.slice(slash + 1) };
  }
  return { scope: null, base: name };
}

/**
 * Detect whether a package name resembles a popular package (typosquat or AI affix).
 * Returns null if exact match or Go module path or benign.
 * @param {string} rawName
 * @param {"npm" | "pypi" | "cargo" | "go"} ecosystem
 * @returns {{ kind: "typosquat" | "affix", target: string, reason: string } | null}
 */
export function detectSquatCandidate(rawName, ecosystem) {
  if (ecosystem === "go") return null;
  const list = POPULAR_BY_ECO[ecosystem];
  const popularSet = NORMALIZED_POPULAR_SETS[ecosystem];
  if (!list || !popularSet) return null;

  const norm = normalizePackageName(rawName, ecosystem);
  if (!norm || popularSet.has(norm)) return null;

  const { scope, base } = ecosystem === "npm" ? splitScope(norm) : { scope: null, base: norm };

  // 1. Separator / punctuation swap (npm/cargo only; PyPI PEP 503 equates them).
  if (ecosystem !== "pypi") {
    const collapsed = norm.replace(/[-_.]/g, "");
    for (const pop of list) {
      if (pop.startsWith("@") && !scope) continue;
      if (scope && !pop.startsWith(`${scope}/`)) continue;
      if (pop.replace(/[-_.]/g, "") === collapsed && pop !== norm) {
        return {
          kind: "typosquat",
          target: pop,
          reason: `separator/punctuation variant of popular ${ecosystem} package "${pop}"`,
        };
      }
    }
  }

  // 2. Scope confusion on npm: e.g., "babel-core" vs "@babel/core" or "tanstack-react-query"
  if (ecosystem === "npm" && !scope) {
    for (const pop of list) {
      if (!pop.startsWith("@")) continue;
      const flattened = pop.slice(1).replace("/", "-");
      if (norm === flattened) {
        return {
          kind: "typosquat",
          target: pop,
          reason: `unscoped name matches flattened scoped package "${pop}"`,
        };
      }
    }
  }

  // 3. Damerau-Levenshtein edit distance check.
  /** @type {string | null} */
  let bestTarget = null;
  let bestDist = Infinity;
  for (const pop of list) {
    const popNorm = normalizePackageName(pop, ecosystem);
    if (ecosystem === "npm") {
      const popParts = splitScope(popNorm);
      // Compare within same scope (both null or both identical scope).
      if (popParts.scope !== scope) continue;
      if (base.length < 4 || popParts.base.length < 4) continue;
      if (Math.abs(base.length - popParts.base.length) > 2) continue;
      const dist = damerauLevenshtein(base, popParts.base);
      const maxDist = popParts.base.length >= 7 ? 2 : 1;
      if (dist >= 1 && dist <= maxDist && dist < bestDist) {
        bestDist = dist;
        bestTarget = pop;
      }
    } else {
      if (norm.length < 4 || popNorm.length < 4) continue;
      if (Math.abs(norm.length - popNorm.length) > 2) continue;
      const dist = damerauLevenshtein(norm, popNorm);
      const maxDist = popNorm.length >= 7 ? 2 : 1;
      if (dist >= 1 && dist <= maxDist && dist < bestDist) {
        bestDist = dist;
        bestTarget = pop;
      }
    }
  }

  if (bestTarget) {
    return {
      kind: "typosquat",
      target: bestTarget,
      reason: `edit distance ${bestDist} from popular ${ecosystem} package "${bestTarget}"`,
    };
  }

  // 4. Common AI-hallucinated affix pattern (e.g., express-pro, fastapi-sdk, py-requests).
  if (!scope) {
    for (const suffix of AI_SUFFIXES) {
      if (norm.endsWith(suffix)) {
        const stem = norm.slice(0, -suffix.length);
        if (stem.length >= 4 && popularSet.has(stem)) {
          return {
            kind: "affix",
            target: stem,
            reason: `appends "${suffix}" to popular ${ecosystem} package "${stem}"`,
          };
        }
      }
    }
    for (const prefix of AI_PREFIXES) {
      if (norm.startsWith(prefix)) {
        const stem = norm.slice(prefix.length);
        if (stem.length >= 4 && popularSet.has(stem)) {
          return {
            kind: "affix",
            target: stem,
            reason: `prepends "${prefix}" to popular ${ecosystem} package "${stem}"`,
          };
        }
      }
    }
  }

  return null;
}
