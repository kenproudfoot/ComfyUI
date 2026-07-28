# Comfy Model Manager

A local Mac app for managing ComfyUI model files between a local ComfyUI `models` folder and an external or shared model-library folder.

The UI can run as a packaged macOS app, or in a browser during development.
A small local Node server performs the file operations.

## Run

Desktop app:

```sh
npm run app
```

Browser development server:

```sh
npm start
```

Open `http://127.0.0.1:5173`.

## Package For macOS

Build a DMG:

```sh
npm run package
```

`npm run release` does the same thing:

```sh
npm run release
```

Release artifacts are written to `release/`:

- `release/Comfy Model Manager-0.1.0-arm64.dmg`

Install by opening the DMG and dragging `Comfy Model Manager.app` from the DMG
window into Applications. Do not drag the intermediate unpacked app from
`release/mac-arm64`; the release script removes that folder after the DMG is
built.

The packaged app is unsigned for local use. macOS may ask you to right-click the
app and choose Open the first time.

## What It Does

- Scans both model folders and keeps relative paths like `vae/model.safetensors`
  or `checkpoints/model.ckpt`.
- Shows which files are on the SSD, checked out locally, or local-only.
- Checks out SSD models by copying them into the matching local folder.
- Returns checked-out models by deleting the local copy.
- Adds new local-only models to the SSD library.
- Optionally removes a newly added local model after copying it to the SSD.

## Optional Path Overrides

Use the gear button in the app to change the local ComfyUI models folder and
the SSD library models folder. The desktop app stores those settings in its
macOS app data folder.

For browser/server development, you can also run with environment variables:

```sh
COMFY_LOCAL_MODELS="/path/to/ComfyUI/models" \
COMFY_MODEL_LIBRARY="/Volumes/YourSSD/AiModelLibrary/ComfyUI/models" \
npm start
```

## Safety Notes

- The server only operates inside the configured local and SSD `models` roots.
- It copies files without overwriting existing destinations.
- Returning a model deletes only the local file; it does not move anything back
  to the SSD.
