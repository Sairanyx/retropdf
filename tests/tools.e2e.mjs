// Drives every tool through a real browser with real files.
//
// The unit tests cover the PDF operations directly, in Node. This covers
// what they cannot: the worker round trip, the transferable buffers, the
// rendering, the download. A corrupt merge output once got through because
// that layer had never been exercised, which is what this is for.
//
// Start the server first, then: node tests/tools.e2e.mjs

import { engine, BASE } from "./browser.mjs"
import { PDFDocument, rgb } from "@cantoo/pdf-lib"
import { unzipSync } from "fflate"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const work = await mkdtemp(join(tmpdir(), "retropdf-"))

let passed = 0
let failed = 0

function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log("  ok    " + name)
  } else {
    failed++
    console.log("  FAIL  " + name + (detail ? "  " + detail : ""))
  }
}

/** A PDF whose pages can be told apart. */
async function makePdf(pages, label) {
  const doc = await PDFDocument.create()
  for (let n = 1; n <= pages; n++) {
    const page = doc.addPage([300, 400])
    page.drawText(label + n, { x: 40, y: 340, size: 36 })
    page.drawRectangle({
      x: 20,
      y: 20,
      width: 40,
      height: 40,
      color: rgb(0.8, 0.2, 0.1),
    })
  }
  const path = join(work, label + ".pdf")
  await writeFile(path, await doc.save())
  return path
}

/** The smallest PNG worth calling an image. */
async function makePng() {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP8z" +
      "8Dwn4GBgYERRIAAAwAJ/wL+CV7BuwAAAABJRU5ErkJggg==",
    "base64",
  )
  const path = join(work, "image.png")
  await writeFile(path, png)
  return path
}

/** Open a tool page and wait for it to settle. */
async function open(browser, path) {
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
    acceptDownloads: true,
  })
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto(BASE + path, { waitUntil: "networkidle" })
  await page
    .waitForFunction(() => document.body.classList.contains("intro-done"), {
      timeout: 12000,
    })
    .catch(() => {})
  await page.waitForTimeout(700)
  return { page, errors }
}

/** Load files and wait until there is something to download. */
async function load(page, files) {
  await page.setInputFiles("#picker", files)
  await page.waitForFunction(
    () => !document.querySelector("#download").disabled,
    { timeout: 30000 },
  )
  // Thumbnails are drawn one at a time after the pages are counted.
  await page.waitForTimeout(1200)
}

/** Switch the workspace to a tool, the way clicking its radio would. */
async function pick(page, mode) {
  await page.evaluate((value) => {
    const radio = document.querySelector(`input[name="mode"][value="${value}"]`)
    radio.checked = true
    radio.dispatchEvent(new Event("change", { bubbles: true }))
  }, mode)
}

/** Click download and keep whatever the browser saved. */
async function save(page, name) {
  const wait = page.waitForEvent("download", { timeout: 30000 })
  await page.click("#download")
  const download = await wait
  const path = join(work, name)
  await download.saveAs(path)
  return { path, suggested: download.suggestedFilename() }
}

async function pagesIn(path) {
  const doc = await PDFDocument.load(await readFile(path))
  return doc.getPageCount()
}

function isZip(bytes) {
  return bytes[0] === 0x50 && bytes[1] === 0x4b
}

const browser = await engine.launch()

try {
  const three = await makePdf(3, "a")
  const two = await makePdf(2, "b")
  const png = await makePng()

  {
    console.log("\nmerge")
    const { page, errors } = await open(browser, "/merge-pdf")
    await load(page, [three, two])
    const { path, suggested } = await save(page, "merged.pdf")
    const n = await pagesIn(path)
    check("both files are in the output", n === 5, "got " + n + " pages, wanted 5")
    check("saved as a PDF", suggested.endsWith(".pdf"), suggested)
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\ndelete pages")
    const { page, errors } = await open(browser, "/remove-pdf-pages")
    await load(page, [three])
    await page.click("[data-position]")
    await page.waitForTimeout(300)
    const { path } = await save(page, "removed.pdf")
    const n = await pagesIn(path)
    check("the chosen page is gone", n === 2, "got " + n + " pages, wanted 2")
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nextract pages")
    const { page, errors } = await open(browser, "/extract-pdf-pages")
    await load(page, [three])
    await page.click("[data-position]")
    await page.waitForTimeout(300)
    const { path } = await save(page, "extracted.pdf")
    const n = await pagesIn(path)
    check("only the chosen page is saved", n === 1, "got " + n + " pages, wanted 1")
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nreorder")
    const { page, errors } = await open(browser, "/reorder-pdf")
    await load(page, [three])
    const before = await page.evaluate(() =>
      [...document.querySelectorAll("[data-position] .num")].map((n) =>
        n.textContent.trim(),
      ),
    )
    await page.locator("[data-position]").first().locator(".mini").nth(1).click()
    await page.waitForTimeout(600)
    const after = await page.evaluate(() =>
      [...document.querySelectorAll("[data-position] .num")].map((n) =>
        n.textContent.trim(),
      ),
    )
    check(
      "the order changes on screen",
      before.join() !== after.join(),
      before + " -> " + after,
    )
    const { path } = await save(page, "reordered.pdf")
    const n = await pagesIn(path)
    check("no page is lost", n === 3, "got " + n + " pages, wanted 3")
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nrotate")
    const { page, errors } = await open(browser, "/rotate-pdf")
    await load(page, [three])
    await page.locator("[data-position]").first().locator(".mini").nth(1).click()
    await page.waitForTimeout(400)
    const { path } = await save(page, "rotated.pdf")
    const doc = await PDFDocument.load(await readFile(path))
    check("no page is lost", doc.getPageCount() === 3)
    const angle = doc.getPage(0).getRotation().angle
    check("the first page is turned", angle !== 0, "angle " + angle)
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nsplit")
    const { page, errors } = await open(browser, "/split-pdf")
    await load(page, [three])
    const { path, suggested } = await save(page, "split.zip")
    const bytes = await readFile(path)
    check("a zip comes back", isZip(bytes), "first bytes " + bytes[0] + "," + bytes[1])
    check("saved as a zip", suggested.endsWith(".zip"), suggested)
    check("the zip has content", bytes.length > 500, bytes.length + " bytes")
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nimages to PDF")
    const { page, errors } = await open(browser, "/jpg-to-pdf")
    await load(page, [png])
    const { path } = await save(page, "fromimages.pdf")
    const n = await pagesIn(path)
    check("one page per image", n === 1, "got " + n + " pages, wanted 1")
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nimages to PDF: dragging and adding more")
    const { page, errors } = await open(browser, "/jpg-to-pdf")
    const picture = await readFile(png)
    const named = (name) => ({ name, mimeType: "image/png", buffer: picture })
    await load(page, [named("first.png"), named("second.png")])

    // The instructions say to drag pictures into order, so a drag has to
    // move them, not only the arrow buttons.
    const boxes = page.locator("#pages [data-position]")
    const from = await boxes.nth(0).boundingBox()
    const to = await boxes.nth(1).boundingBox()
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 3)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 3, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(400)
    const names = await page.$$eval("#pages .num", (labels) => labels.map((l) => l.textContent))
    check("dragging moves a picture", names.join(",") === "second.png,first.png", names.join(","))

    // Adding in batches still counts against the limit on how many files
    // can be open at once, rather than each batch being judged alone.
    const batch = (from, count) =>
      Array.from({ length: count }, (_, i) => named(`p${from + i}.png`))
    await page.setInputFiles("#picker", batch(0, 30))
    await page.waitForTimeout(800)
    await page.setInputFiles("#picker", batch(30, 25))
    await page.waitForTimeout(800)
    const said = await page.textContent("#result")
    check("adding past the limit in batches is refused", /\b57\b/.test(said) && /50/.test(said), said)
    check(
      "nothing past the limit was added",
      (await page.$$eval("#pages [data-position]", (b) => b.length)) === 32,
    )
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nPDF to images")
    const { page, errors } = await open(browser, "/pdf-to-jpg")
    await load(page, [three])
    const { path, suggested } = await save(page, "toimages.zip")
    const bytes = await readFile(path)
    check("a zip comes back", isZip(bytes))
    check("saved as a zip", suggested.endsWith(".zip"), suggested)
    check("the zip has content", bytes.length > 500, bytes.length + " bytes")
    // The page is called PDF to JPG, so JPG is what it makes unless asked.
    const inside = unzipSync(new Uint8Array(bytes))
    const jpgs = Object.entries(inside).filter(
      ([name, data]) => name.endsWith(".jpg") && data[0] === 0xff && data[1] === 0xd8,
    )
    check("one real JPG per page", jpgs.length === 3, Object.keys(inside).join(" "))
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nworkspace")
    const { page, errors } = await open(browser, "/workspace")
    await load(page, [three])
    // Choosing a file once and running it through several tools is what the
    // workspace is for, so switching keeps what is open.
    await pick(page, "extract")
    await page.waitForTimeout(600)
    check(
      "switching tools keeps the open file",
      await page.evaluate(
        () => document.querySelectorAll("[data-position]").length === 3,
      ),
    )

    // Switching between PDF tools more than once still keeps the file. Each
    // radio used to remember the previous tool separately, so the second
    // switch compared against a stale answer and got it wrong.
    for (const tool of ["rotate", "reorder", "remove"]) {
      await pick(page, tool)
      await page.waitForTimeout(400)
    }
    check(
      "switching tools repeatedly keeps the open file",
      await page.evaluate(
        () => document.querySelectorAll("[data-position]").length === 3,
      ),
    )

    // Images to PDF is the exception: it takes a different kind of file, so
    // carrying a PDF across would leave the page showing what it cannot use.
    // Because that throws work away, it asks first.
    let asked = 0
    page.on("dialog", (dialog) => {
      asked++
      dialog.accept()
    })

    await pick(page, "frimages")
    await page.waitForTimeout(600)
    check("switching to images asks before clearing", asked === 1, "asked " + asked)
    check(
      "switching to images clears the PDF",
      await page.evaluate(
        () => document.querySelectorAll("[data-position]").length === 0,
      ),
    )

    await pick(page, "extract")
    await page.waitForTimeout(400)
    await load(page, [three])
    await page.click("[data-position]")
    await page.waitForTimeout(300)
    const { path, suggested } = await save(page, "workspace.pdf")
    const n = await pagesIn(path)
    check("the chosen page is saved", n === 1, "got " + n + " pages, wanted 1")
    // Named after what went in, so the download lands beside the original
    // rather than as a generic name every run would overwrite.
    check(
      "the saved file is named after the original",
      suggested.startsWith("a") && suggested.endsWith("-extract.pdf"),
      suggested,
    )
    check("no page errors", errors.length === 0, errors.join("; "))
    await page.close()
  }

  {
    console.log("\nguards")
    const { page } = await open(browser, "/workspace")

    // Dragging only reorders on the tools that put pages in an order. On the
    // rest the page must not lift and follow the pointer, since that says the
    // gesture worked when nothing will come of it.
    await load(page, [three])
    await pick(page, "remove")
    await page.waitForTimeout(400)

    const first = page.locator("[data-position]").first()
    // The panel sits below the fold on a tall page, and a pointer cannot be
    // put on something that is not on screen.
    await first.scrollIntoViewIfNeeded()
    await page.waitForTimeout(400)
    const box = await first.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 2, box.y + box.height / 2, { steps: 10 })
    check(
      "no drag starts on a tool that does not reorder",
      await page.evaluate(
        () => !document.body.classList.contains("dragging-page"),
      ),
    )
    await page.mouse.up()
    await page.waitForTimeout(200)

    // The same gesture on a reordering tool does lift the page.
    await pick(page, "reorder")
    await page.waitForTimeout(400)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 2, box.y + box.height / 2, { steps: 10 })
    check(
      "a drag does start on the reorder tool",
      await page.evaluate(() =>
        document.body.classList.contains("dragging-page"),
      ),
    )
    await page.mouse.up()
    await page.waitForTimeout(300)

    // Leaving with files open throws the work away, so the page asks the
    // browser to warn first.
    //
    // Tested by firing the event and seeing whether our handler cancelled it,
    // rather than by looking for the dialogue. Whether the dialogue actually
    // appears is the browser's decision, not ours: Chromium suppresses it
    // unless the reader has interacted with the page, and does so
    // inconsistently when driven automatically. Cancelling the event is the
    // whole of what this code does, so that is what is worth checking.
    const cancelled = await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })
    check("leaving with files open warns first", cancelled)

    // With nothing open there is nothing to lose, so it must not warn.
    const quiet = await page.evaluate(() => {
      document.querySelector("#start-over").click()
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })
    check("leaving an empty page does not warn", !quiet)

    await page.close()
  }
} finally {
  await browser.close()
  await rm(work, { recursive: true, force: true })
}

console.log("\n" + passed + " passed, " + failed + " failed")
process.exit(failed ? 1 : 0)
