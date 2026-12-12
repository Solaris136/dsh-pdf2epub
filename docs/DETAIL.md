Say "turn this book into an EPUB" in a session: the main session calls `pdf2epub_begin` once, hands the pages to the vision model in batches of 8, and `pdf2epub_assemble` writes the book; subagents can transcribe different batches in parallel.

- **Output**: a `<title>/` folder beside the PDF with `<title>.epub`, `.book.json` and `.report.json`; the page cache lives there too, so a stopped run resumes where it left off.
- **Scans**: pages whose text layer cannot be trusted are rendered and sent to the vision model; with an OCR key in the plugin settings they can go through OCR instead (free quota, stored on this machine).
- **Network**: only the vision model you picked (and the optional OCR endpoint) is called, and page images go nowhere else.
- **Turning it off**: the `pdf2epub_*` tools and the `.epub` reader disappear; books already produced are unaffected.

The full parameter list, directory layout, cache rules and known limitations are in the repository [README](https://github.com/Solaris136/dsh-pdf2epub#readme).
