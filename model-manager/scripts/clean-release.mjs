import fs from "node:fs/promises";
import path from "node:path";

const intermediateAppFolder = path.resolve("release/mac-arm64");

await fs.rm(intermediateAppFolder, { force: true, recursive: true });
console.log(`Removed intermediate build folder: ${intermediateAppFolder}`);
