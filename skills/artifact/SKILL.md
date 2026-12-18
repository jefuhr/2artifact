---
name: artifact
description: Publish an HTML page (report, dashboard, diagram, prototype, write-up) to your self-hosted artifact host and get a shareable link, optionally password protected. Use when asked for an artifact, a page or link to view or share, or to publish/host/share HTML. Also read before writing a page that will be published there, since it sets the size and speed rules.
---

# artifact

Pages live at `$ARTIFACT_URL/<id>`. They expire 7 days (by default) after
the last publish and may then be deleted, so never use one as the only copy of
something that matters. Links are unlisted, not private: add a password for
anything sensitive.

## Publish

Write the page to a file first, then publish the file. Do not paste the HTML
into a tool call a second time.

```sh
artifact publish page.html                      # prints the URL
artifact publish page.html --slug q3-report     # readable URL; same slug again = update in place
artifact publish page.html --password hunter2   # visitors must enter the password
artifact publish ./site                         # folder with index.html (+ assets)
artifact check page.html                        # size/speed warnings only, publishes nothing
artifact list                                   # what is live
artifact rm <id>                                # delete now
```

Needs `ARTIFACT_URL` and `ARTIFACT_TOKEN` in the environment (or `{"url", "token"}` in `~/.config/artifact/config.json`).
If the token is missing, say so and stop; do not look for it elsewhere.

No CLI on this machine? One request does it:

```sh
curl -sS -X POST "$ARTIFACT_URL/api/artifacts?slug=q3-report" \
  -H "Authorization: Bearer $ARTIFACT_TOKEN" -H "Content-Type: text/html" \
  -H "X-Artifact-Password: hunter2" \
  --data-binary @page.html            # slug and password are optional; returns {"url": …}
```

No shell at all? Use the MCP server at `$ARTIFACT_URL/mcp`
(tools `publish_artifact`, `list_artifacts`, `delete_artifact`).

Give the user the URL, and the password if you set one. Fix `artifact publish`
warnings before sharing unless there is a reason not to.

## Make it small and fast

Target: one `index.html`, under 100 KB, zero external requests, readable on a
phone. Every byte is stored, archived and downloaded again by each viewer.

- **One self-contained file.** Inline the CSS in one `<style>` and the JS in
  one `<script>` at the end of `<body>`. No build step, no bundler output.
- **No frameworks or CDNs.** No React, Tailwind, Bootstrap, jQuery, chart or
  icon libraries. Plain HTML, CSS and a little vanilla JS cover reports,
  dashboards and most interactive pages. External requests also break when the
  archived copy is opened offline.
- **System fonts only:** `font-family: system-ui, sans-serif` and
  `ui-monospace, monospace`. No web fonts.
- **Draw with SVG and CSS**, not images: charts, diagrams and icons as inline
  `<svg>`; gradients and shapes in CSS. Use Unicode or inline SVG for icons.
- **Images only when the content is the image** (a photo, a screenshot).
  Resize to the displayed size (at most 1600px wide), save as WebP or AVIF,
  publish as a separate file in a folder, and add `width`, `height` and
  `loading="lazy"`. Never base64 an image over a few KB: it adds 33% and cannot
  be cached or lazy-loaded.
- **Data goes in as data.** Embed rows once as a JSON array and render them
  with a loop instead of writing out hundreds of repeated HTML rows. Include
  only the fields and precision the page shows. Aggregate before embedding:
  the page needs the 50 points it plots, not the 50,000 they came from.
- **Render static content as HTML**, not through JS, so it paints immediately.
  Use JS only for real interaction (sorting, filtering, toggles).
- **Light on the device:** no animation loops, polling timers, canvas redraws
  or scroll listeners unless the page is about them. Prefer CSS transitions and
  `<details>` to scripted effects.
- **Always include** `<!doctype html>`, `<meta charset="utf-8">`,
  `<meta name="viewport" content="width=device-width,initial-scale=1">`, a
  `<title>`, and `:root { color-scheme: light dark }` so both themes work.
- Skip video and audio. Link to them instead.

Starting point:

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Title</title>
<style>
	:root { color-scheme: light dark; }
	body { font: 16px/1.5 system-ui, sans-serif; max-width: 70ch; margin: 2rem auto; padding: 0 1rem; }
</style>
<h1>Title</h1>
</html>
```

## Limits

- 25 MB per file; slugs are 3-64 characters of `a-z`, `0-9`, `-`.
- File names: letters, digits, `.`, `_`, `-`. Dotfiles, `node_modules` and
  source maps are skipped when publishing a folder.
- All artifacts share one origin, so do not put secrets in page JS and do not
  rely on `localStorage` staying private between artifacts.
