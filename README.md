# PDF Studio

Web app for editing PDFs in the browser: edit existing text, add text, images, signatures, shapes and
comments, manage pages, and export the edited PDF.

- `server.js` – Express server. MuPDF (WASM) extracts text, renders pages and removes original glyphs;
  pdf-lib + fontkit draws the new content.
- `public/` – UI (vanilla HTML/CSS/JS).
- `fonts/` – bundled fonts (Inter, Noto Sans/Serif/Mono, Noto Sans Symbols 2), SIL Open Font License
  (`fonts/OFL-*.txt`). On Windows, system fonts (Arial, Times New Roman…) are offered as extras.

## Run locally

```
npm install
npm start            # http://localhost:3000
npm run test:qa      # regression suite (Windows; generates its own fixtures)
```

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `MAX_UPLOAD_MB` | 50 | Max PDF size |
| `MAX_TOTAL_BYTES` | 1 GB | Cap for PDFs held in memory (LRU eviction) |
| `UPLOADS_PER_10MIN` | 60 in production, unlimited otherwise | Uploads per IP per 10 minutes |
| `SITE_PASSWORD` | – | If set, the site asks for this password (HTTP Basic auth, any username) |
| `FONT_DIR` | `C:\Windows\Fonts` on Windows | Extra system font directory |

## Deploy on Render

`render.yaml` describes the service (`dbvpdf-editor`, free plan). In Render: **New → Blueprint**, pick this
repository, then set `SITE_PASSWORD` when asked.

## License

This app uses [MuPDF](https://mupdf.com), licensed under the GNU AGPL v3. Anyone who uses the app over a
network is entitled to its complete source code, so this repository must stay publicly available (or a
commercial MuPDF license must be obtained from Artifex).
