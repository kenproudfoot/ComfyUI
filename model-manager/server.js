import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const defaultConfig = {
  host: process.env.HOST || "127.0.0.1",
  libraryModelsPath: process.env.COMFY_MODEL_LIBRARY || "",
  localModelsPath: process.env.COMFY_LOCAL_MODELS || "",
  port: Number(process.env.PORT || 5173),
};

let config = { ...defaultConfig };
let configPath = process.env.COMFY_MODEL_MANAGER_CONFIG || path.join(os.homedir(), ".comfy-model-manager.json");

const modelExtensions = new Set([
  ".bin",
  ".ckpt",
  ".gguf",
  ".onnx",
  ".pt",
  ".pth",
  ".safetensors",
  ".sft",
]);

const mimeTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
]);

const operations = new Map();
const operationTtlMs = 1000 * 60 * 60;

const sendJson = (response, status, payload) => {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
};

const sendError = (response, status, error) => {
  sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
};

const getOperationSnapshot = (operation) => ({
  copiedBytes: operation.copiedBytes,
  currentBytes: operation.currentBytes,
  currentPath: operation.currentPath,
  currentTotal: operation.currentTotal,
  error: operation.error,
  finishedAt: operation.finishedAt,
  id: operation.id,
  message: operation.message,
  name: operation.name,
  operation: operation.operation,
  paths: operation.paths,
  startedAt: operation.startedAt,
  status: operation.status,
  totalBytes: operation.totalBytes,
});

const cleanupOperations = () => {
  const now = Date.now();
  for (const [id, operation] of operations) {
    if (operation.finishedAt && now - operation.finishedAt > operationTtlMs) {
      operations.delete(id);
    }
  }
};

const createOperation = (operation, paths, name) => {
  cleanupOperations();
  const now = Date.now();
  const record = {
    copiedBytes: 0,
    currentBytes: 0,
    currentPath: "",
    currentTotal: 0,
    error: "",
    finishedAt: null,
    id: randomUUID(),
    message: "",
    name,
    operation,
    paths,
    startedAt: now,
    status: "running",
    totalBytes: 0,
  };
  operations.set(record.id, record);
  return record;
};

const finishOperation = (operation, message) => {
  operation.status = "success";
  operation.message = message;
  operation.finishedAt = Date.now();
};

const failOperation = (operation, error) => {
  operation.status = "error";
  operation.error = error instanceof Error ? error.message : String(error);
  operation.finishedAt = Date.now();
};

const exists = async (targetPath) => {
  try {
    await fs.access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

const loadSavedConfig = async () => {
  try {
    const savedConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
    config = {
      ...config,
      libraryModelsPath: savedConfig.libraryModelsPath || config.libraryModelsPath,
      localModelsPath: savedConfig.localModelsPath || config.localModelsPath,
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
};

const validateModelRoot = async (label, targetPath) => {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return { exists: false, isDirectory: false, ok: false, path: "", reason: `${label} path is required.` };
  }

  const resolvedPath = path.resolve(targetPath.trim());
  if (!path.isAbsolute(resolvedPath)) {
    return { exists: false, isDirectory: false, ok: false, path: resolvedPath, reason: `${label} path must be absolute.` };
  }

  try {
    const stat = await fs.stat(resolvedPath);
    const isDirectory = stat.isDirectory();
    return {
      exists: true,
      isDirectory,
      ok: isDirectory,
      path: resolvedPath,
      reason: isDirectory ? "" : `${label} path must be a folder.`,
    };
  } catch (error) {
    return {
      exists: false,
      isDirectory: false,
      ok: false,
      path: resolvedPath,
      reason: error.code === "ENOENT" ? `${label} folder does not exist.` : error.message,
    };
  }
};

const getConfigStatus = async () => {
  const [local, library] = await Promise.all([
    validateModelRoot("Local models", config.localModelsPath),
    validateModelRoot("SSD library", config.libraryModelsPath),
  ]);

  return {
    configured: local.ok && library.ok,
    config: {
      host: config.host,
      libraryModelsPath: config.libraryModelsPath || "",
      localModelsPath: config.localModelsPath || "",
      port: config.port,
    },
    validation: { library, local },
  };
};

const saveConfig = async (nextConfig) => {
  const localPath = typeof nextConfig.localModelsPath === "string" ? nextConfig.localModelsPath.trim() : "";
  const libraryPath =
    typeof nextConfig.libraryModelsPath === "string" ? nextConfig.libraryModelsPath.trim() : "";
  const [local, library] = await Promise.all([
    validateModelRoot("Local models", localPath),
    validateModelRoot("SSD library", libraryPath),
  ]);

  if (!local.ok || !library.ok) {
    const errors = [local.reason, library.reason].filter(Boolean).join(" ");
    const error = new Error(errors || "Model folders are not valid.");
    error.statusCode = 400;
    error.validation = { library, local };
    throw error;
  }

  config = {
    ...config,
    libraryModelsPath: library.path,
    localModelsPath: local.path,
  };

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      {
        libraryModelsPath: config.libraryModelsPath,
        localModelsPath: config.localModelsPath,
      },
      null,
      2,
    )}\n`,
  );

  return getConfigStatus();
};

const normalizeRelativePath = (relativePath) => {
  if (typeof relativePath !== "string" || !relativePath.trim()) {
    throw new Error("A model path is required.");
  }

  const normalized = path.posix.normalize(relativePath.replaceAll("\\", "/"));
  if (normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)) {
    throw new Error(`Refusing unsafe model path: ${relativePath}`);
  }
  return normalized;
};

const resolveInside = (root, relativePath) => {
  const normalized = normalizeRelativePath(relativePath);
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, normalized);
  if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Refusing path outside model root: ${relativePath}`);
  }
  return resolvedPath;
};

const getRequestBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const isModelFile = (filePath) => {
  const basename = path.basename(filePath);
  if (basename.startsWith(".")) return false;
  return modelExtensions.has(path.extname(basename).toLowerCase());
};

const walkModels = async (rootPath) => {
  if (!rootPath) return [];
  const rootExists = await exists(rootPath);
  if (!rootExists) return [];

  const models = [];
  const walk = async (directory) => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name.startsWith(".")) return;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
          return;
        }
        if (!entry.isFile() || !isModelFile(fullPath)) return;

        const stat = await fs.stat(fullPath);
        models.push({
          mtimeMs: stat.mtimeMs,
          relativePath: path.relative(rootPath, fullPath).split(path.sep).join("/"),
          size: stat.size,
        });
      }),
    );
  };

  await walk(rootPath);
  return models;
};

const getCategory = (relativePath) => {
  const [category = "root"] = relativePath.split("/");
  return category || "root";
};

const getInventory = async () => {
  const configStatus = await getConfigStatus();
  if (!configStatus.configured) {
    return {
      ...configStatus,
      categories: [],
      models: [],
      ssdConnected: false,
    };
  }

  const [libraryModels, localModels] = await Promise.all([
    walkModels(config.libraryModelsPath),
    walkModels(config.localModelsPath),
  ]);
  const libraryByPath = new Map(libraryModels.map((model) => [model.relativePath, model]));
  const localByPath = new Map(localModels.map((model) => [model.relativePath, model]));
  const paths = [...new Set([...libraryByPath.keys(), ...localByPath.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );

  const models = paths.map((relativePath) => {
    const library = libraryByPath.get(relativePath);
    const local = localByPath.get(relativePath);
    const inLibrary = Boolean(library);
    const checkedOut = Boolean(inLibrary && local);
    return {
      category: getCategory(relativePath),
      checkedOut,
      inLibrary,
      libraryModifiedAt: library?.mtimeMs || null,
      librarySize: library?.size || 0,
      localModifiedAt: local?.mtimeMs || null,
      localOnly: Boolean(local && !library),
      localSize: local?.size || 0,
      name: path.basename(relativePath),
      relativePath,
    };
  });

  const categories = [...new Set(models.map((model) => model.category))].sort((a, b) =>
    a.localeCompare(b),
  );

  return {
    categories,
    config: configStatus.config,
    configured: true,
    models,
    ssdConnected: await exists(config.libraryModelsPath),
    validation: configStatus.validation,
  };
};

const requireLibrary = async () => {
  if (!(await exists(config.libraryModelsPath))) {
    throw new Error(`SSD library is not connected at ${config.libraryModelsPath}`);
  }
};

const getFileSize = async (root, relativePath) => {
  const filePath = resolveInside(root, relativePath);
  if (!(await exists(filePath))) return 0;
  const stat = await fs.stat(filePath);
  return stat.isFile() ? stat.size : 0;
};

const copyModel = async (fromRoot, toRoot, relativePath, operation) => {
  const source = resolveInside(fromRoot, relativePath);
  const destination = resolveInside(toRoot, relativePath);
  if (!(await exists(source))) {
    throw new Error(`Source model does not exist: ${relativePath}`);
  }
  if (await exists(destination)) {
    throw new Error(`Destination already exists: ${relativePath}`);
  }

  await fs.mkdir(path.dirname(destination), { recursive: true });
  const stat = await fs.stat(source);
  operation.currentPath = relativePath;
  operation.currentBytes = 0;
  operation.currentTotal = stat.size;

  const meter = new Transform({
    transform(chunk, encoding, callback) {
      operation.currentBytes += chunk.length;
      operation.copiedBytes += chunk.length;
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      createReadStream(source),
      meter,
      createWriteStream(destination, { flags: "wx" }),
    );
  } catch (error) {
    await fs.rm(destination, { force: true }).catch(() => {});
    throw error;
  }
};

const removeLocalModel = async (relativePath, operation = null) => {
  const localPath = resolveInside(config.localModelsPath, relativePath);
  if (!(await exists(localPath))) return;
  const stat = await fs.stat(localPath);
  if (!stat.isFile()) {
    throw new Error(`Refusing to remove non-file path: ${relativePath}`);
  }
  if (operation) {
    operation.currentPath = relativePath;
    operation.currentBytes = stat.size;
    operation.currentTotal = stat.size;
    operation.copiedBytes += stat.size;
  }
  await fs.rm(localPath);
};

const runCheckoutOperation = async (operation) => {
  try {
    await requireLibrary();
    operation.totalBytes = (
      await Promise.all(operation.paths.map((relativePath) => getFileSize(config.libraryModelsPath, relativePath)))
    ).reduce((sum, size) => sum + size, 0);
    for (const relativePath of operation.paths) {
      await copyModel(config.libraryModelsPath, config.localModelsPath, relativePath, operation);
    }
    finishOperation(
      operation,
      `Checked out ${operation.paths.length} model${operation.paths.length === 1 ? "" : "s"}.`,
    );
  } catch (error) {
    failOperation(operation, error);
  }
};

const runReturnOperation = async (operation) => {
  try {
    operation.totalBytes = (
      await Promise.all(operation.paths.map((relativePath) => getFileSize(config.localModelsPath, relativePath)))
    ).reduce((sum, size) => sum + size, 0);
    for (const relativePath of operation.paths) {
      await removeLocalModel(relativePath, operation);
    }
    finishOperation(
      operation,
      `Returned ${operation.paths.length} local model${operation.paths.length === 1 ? "" : "s"}.`,
    );
  } catch (error) {
    failOperation(operation, error);
  }
};

const runAddOperation = async (operation, { removeLocal = false } = {}) => {
  try {
    await requireLibrary();
    operation.totalBytes = (
      await Promise.all(operation.paths.map((relativePath) => getFileSize(config.localModelsPath, relativePath)))
    ).reduce((sum, size) => sum + size, 0);
    for (const relativePath of operation.paths) {
      await copyModel(config.localModelsPath, config.libraryModelsPath, relativePath, operation);
      if (removeLocal) {
        await removeLocalModel(relativePath);
      }
    }
    finishOperation(
      operation,
      `Added ${operation.paths.length} model${operation.paths.length === 1 ? "" : "s"} to the SSD library.`,
    );
  } catch (error) {
    failOperation(operation, error);
  }
};

const handleApi = async (request, response, pathname) => {
  if (request.method === "GET" && pathname === "/api/inventory") {
    sendJson(response, 200, await getInventory());
    return;
  }

  if (request.method === "GET" && pathname === "/api/config") {
    sendJson(response, 200, await getConfigStatus());
    return;
  }

  if (request.method === "PUT" && pathname === "/api/config") {
    try {
      sendJson(response, 200, await saveConfig(await getRequestBody(request)));
    } catch (error) {
      sendJson(response, error.statusCode || 500, {
        error: error.message,
        validation: error.validation,
      });
    }
    return;
  }

  const operationMatch = pathname.match(/^\/api\/operations\/([^/]+)$/);
  if (request.method === "GET" && operationMatch) {
    const operation = operations.get(operationMatch[1]);
    if (!operation) {
      sendError(response, 404, "Operation not found");
      return;
    }
    sendJson(response, 200, getOperationSnapshot(operation));
    return;
  }

  if (request.method !== "POST") {
    sendError(response, 405, "Method not allowed");
    return;
  }

  const body = await getRequestBody(request);
  const paths = Array.isArray(body.paths) ? body.paths.map(normalizeRelativePath) : [];
  if (paths.length === 0) {
    throw new Error("Select at least one model.");
  }

  if (pathname === "/api/checkout") {
    const operation = createOperation("checkout", paths, "Checking out models");
    runCheckoutOperation(operation);
    sendJson(response, 202, getOperationSnapshot(operation));
    return;
  }

  if (pathname === "/api/return") {
    const operation = createOperation("return", paths, "Returning models");
    runReturnOperation(operation);
    sendJson(response, 202, getOperationSnapshot(operation));
    return;
  }

  if (pathname === "/api/add") {
    const operation = createOperation("add", paths, "Adding models to SSD");
    runAddOperation(operation, { removeLocal: Boolean(body.removeLocal) });
    sendJson(response, 202, getOperationSnapshot(operation));
    return;
  }

  sendError(response, 404, "Unknown API route");
};

const serveStatic = async (request, response, pathname) => {
  const cleanPath = pathname === "/" ? "/index.html" : pathname;
  const relativePath = normalizeRelativePath(cleanPath.slice(1));
  const filePath = resolveInside(__dirname, relativePath);

  if (!(await exists(filePath))) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }

  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }

  const contentType = mimeTypes.get(path.extname(filePath).toLowerCase()) || "application/octet-stream";
  response.writeHead(200, { "Content-Type": contentType });
  createReadStream(filePath).pipe(response);
};

const createHttpServer = () => http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url.pathname);
      return;
    }
    await serveStatic(request, response, url.pathname);
  } catch (error) {
    sendError(response, 500, error);
  }
});

export const startServer = (overrides = {}) =>
  new Promise(async (resolve, reject) => {
    const { configPath: nextConfigPath, ...configOverrides } = overrides;
    configPath = nextConfigPath || configPath;
    config = { ...defaultConfig, ...configOverrides };
    try {
      await loadSavedConfig();
    } catch (error) {
      reject(error);
      return;
    }
    const server = createHttpServer();
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : config.port;
      config.port = port;
      const url = `http://${config.host}:${port}`;
      console.log(`Comfy Model Manager running at ${url}`);
      console.log(`Local models: ${config.localModelsPath}`);
      console.log(`SSD library:  ${config.libraryModelsPath}`);
      resolve({ config: { ...config, port }, server, url });
    });
  });

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
