import * as pdfjs from "/static/js/vendor/pdf.min.mjs"
import { call } from "/static/js/pdf-worker.js"
// splitRanges is plain arithmetic with no PDF work, so it runs here rather
// than costing a round trip to the worker.
import { splitRanges, imageKind } from "/static/js/pdf-operations.js"
import { checkSelection, looksLikePdf, LIMITS, MAX_FILES, formatSize, deviceName } from "/static/js/limits.js"
import { acceptDroppedFiles, makeReorderable } from "/static/js/dragdrop.js"
import { say, count } from "/static/js/words.js"

// pdf.js parses on its own background thread and needs to know where that
// code lives. Without this it fails with an unhelpful error.
pdfjs.GlobalWorkerOptions.workerSrc = "/static/js/vendor/pdf.worker.min.mjs"

const picker = document.querySelector("#picker")
const result = document.querySelector("#result")
const pagesEl = document.querySelector("#pages")
const downloadBtn = document.querySelector("#download")
const startOver = document.querySelector("#start-over")

// Anyone who has asked their system for less movement gets none: pages
// change place instantly rather than sliding.
const wantsLessMotion =
  window.matchMedia("(prefers-reduced-motion: reduce)").matches
/**
 * Light the download button once there is something to save.
 *
 * The same lamp the navigation uses: dark when there is nothing to do, lit
 * when there is. Only Download carries one. The Select button is already the
 * accent colour, so a lamp in that colour on top of it says nothing.
 *
 * Driven from the button's own disabled state rather than toggled at each
 * call site, so the lamp cannot drift out of step with what the page holds.
 */
function paintLamps() {
  downloadBtn?.classList.toggle("on", !downloadBtn.disabled)
  // Nothing open, nothing to clear.
  if (startOver) {
    startOver.hidden = order.length === 0 && chosenImages.length === 0
  }
}

/**
 * Say whether the page is busy.
 *
 * Shows in two places at once: the pointer becomes an hourglass, which is
 * where the eye already is, and the status line grows a blinking indicator,
 * which stays visible when the pointer is somewhere else entirely.
 *
 * Counted rather than set to a flag, since reading several files starts and
 * finishes several times over and the last one finishing must not clear an
 * indicator another is still relying on.
 */
let busy = 0
function working(yes) {
  busy = Math.max(0, busy + (yes ? 1 : -1))
  document.body.classList.toggle("working", busy > 0)
  result.classList.toggle("busy", busy > 0)
}
// Present only on the pages that use them.
const splitOptions = document.querySelector("#split-options")
const imageOptions = document.querySelector("#image-options")
const exportOptions = document.querySelector("#export-options")

// Every page currently in the workspace, in output order. Each entry is
// { doc, page, rotate, key }, where `doc` is a worker document id and `key`
// identifies the entry for selection and thumbnail lookup.
let order = []

// Keys of the pages the user clicked.
const marked = new Set()

// Loaded files, keyed by worker document id, so names can be shown.
const files = new Map()

// Rendered thumbnails, keyed by entry key. Rendering is the slow part, so
// each page is drawn once and the canvas is then moved around.
const thumbnails = new Map()

// The opened pdf.js documents, by worker document id, so a page can be drawn
// again at a larger size without reading the file a second time.
const rendered = new Map()

// Chosen images, for the images to PDF tool. Kept as bytes because they are
// not PDFs and never reach the worker as documents.
let chosenImages = []

// Bytes of everything currently loaded, to keep one operation within what
// a browser tab can hold.
let loadedBytes = 0

// pdf.js documents kept for exporting pages as images, keyed by worker
// document id, so the bytes are only fetched back once per file.
const renderCache = new Map()

// The workspace has a tool switcher. A focused tool page does not, and
// states its tool in data-mode instead.
const workspace = document.querySelector("#workspace")
const switcher = document.querySelector('input[name="mode"]')

function currentMode() {
  const chosen = document.querySelector('input[name="mode"]:checked')
  return chosen ? chosen.value : workspace.dataset.mode
}

// What each mode sends to the worker, and what to call the result.
const modes = {
  merge: {
    controls: "move",
    get hint() {
      return say("js.hint.merge")
    },
    items: () => order.slice(),
    suffix: "-merged",
    get empty() {
      return say("js.empty.merge")
    },
  },
  remove: {
    controls: "select",
    get hint() {
      return say("js.hint.remove")
    },
    items: () => order.filter((entry) => !marked.has(entry.key)),
    suffix: "-edited",
    get empty() {
      return say("js.empty.remove")
    },
  },
  extract: {
    controls: "select",
    get hint() {
      return say("js.hint.extract")
    },
    items: () => order.filter((entry) => marked.has(entry.key)),
    suffix: "-extract",
    get empty() {
      return say("js.empty.extract")
    },
  },
  reorder: {
    controls: "move",
    get hint() {
      return say("js.hint.reorder")
    },
    items: () => order.slice(),
    suffix: "-reordered",
    get empty() {
      return say("js.empty.reorder")
    },
  },
  rotate: {
    controls: "turn",
    get hint() {
      return say("js.hint.rotate")
    },
    items: () => order.slice(),
    suffix: "-rotated",
    get empty() {
      return say("js.empty.rotate")
    },
  },
  toimages: {
    controls: "none",
    get hint() {
      return say("js.hint.toimages")
    },
    items: () => order.slice(),
    suffix: "-images",
    get empty() {
      return say("js.empty.toimages")
    },
  },
  frimages: {
    controls: "none",
    get hint() {
      return say("js.hint.frimages")
    },
    items: () => [],
    suffix: "",
    get empty() {
      return say("js.empty.frimages")
    },
  },
  split: {
    controls: "none",
    get hint() {
      return say("js.hint.split")
    },
    items: () => order.slice(),
    suffix: "-split",
    get empty() {
      return say("js.empty.split")
    },
  },
}

// Images to PDF takes pictures, every other tool takes PDFs. The picker is
// hidden behind a styled label, so the label has to say what will open.
const pickerLabel = document.querySelector('label[for="picker"]')

function applyAccept() {
  const wantsImages = currentMode() === "frimages"
  picker.accept = wantsImages ? "image/jpeg,image/png" : "application/pdf"

  if (pickerLabel) {
    const led = pickerLabel.querySelector(".led")
    pickerLabel.textContent = wantsImages ? say("js.select_images") : say("js.select_files")
    if (led) pickerLabel.appendChild(led)
  }
}

applyAccept()
showLimit()

// Say up front what this device can handle, rather than only mentioning it
// when someone has already chosen a file that is too big.
function showLimit() {
  const note = document.querySelector("#limit-note")
  if (!note) return

  // Named after whatever the reader is actually using, so the figure reads
  // as something measured about their machine rather than a rule we invented.
  // It falls back to "device" whenever the browser will not say plainly.
  //
  // The figures come first: the old wording opened with "On this device you
  // can work with up to", which buried the one thing being asked for in the
  // middle of a sentence.
  note.textContent =
    say("js.limit.note", {
      device: deviceName(),
      perFile: formatSize(LIMITS.maxFile),
      total: formatSize(LIMITS.maxTotal),
    }) + (LIMITS.mobile ? " " + say("js.limit.more") : "")
}

/**
 * Show only the options belonging to the current tool.
 *
 * A focused tool page renders just its own panel, so most of these are
 * absent there. The workspace has all three and swaps between them.
 */
function showOptionsForMode() {
  const mode = currentMode()
  if (splitOptions) splitOptions.hidden = mode !== "split"
  if (imageOptions) imageOptions.hidden = mode !== "frimages"
  if (exportOptions) exportOptions.hidden = mode !== "toimages"
}

// Run once on load as well as on every change, or the workspace opens with
// every panel showing at once.
showOptionsForMode()

// Switching tools in the workspace keeps whatever is already open.
//
// That is the point of the workspace: choose a file once, then run it
// through several tools. Clearing on every switch made it a slower version
// of the single tool pages, since the file had to be chosen again each time.
//
// Images to PDF is the exception, because it takes pictures and everything
// else takes PDFs. Carrying one across would leave the page showing files
// the new tool cannot use.
//
// The tool in use, kept in one place rather than one copy per radio. Each
// radio keeping its own idea of the previous tool was the bug: the second
// switch into Images to PDF compared against a stale copy, found no change,
// and left the PDF on screen under a tool that cannot read it.
let lastMode = currentMode()

const takesImages = (mode) => mode === "frimages"

for (const radio of document.querySelectorAll('input[name="mode"]')) {
  radio.addEventListener("change", () => {
    const mode = currentMode()
    const formatChanged = takesImages(mode) !== takesImages(lastMode)

    // Whatever is open is about to be dropped, and the reader may have spent
    // a while getting it into shape. Asked before the switch rather than
    // after, so declining leaves them exactly where they were.
    if (formatChanged && (order.length || chosenImages.length)) {
      if (!window.confirm(say("js.confirm.switch_format"))) {
        // Put the tick back on the tool they were using. Setting `checked`
        // fires no change event, so this does not come back round.
        const back = document.querySelector(
          `input[name="mode"][value="${lastMode}"]`,
        )
        if (back) back.checked = true
        return
      }
    }

    lastMode = mode

    // Page marks belong to the tool that made them: pages picked to remove
    // are not pages picked to keep.
    marked.clear()
    showOptionsForMode()
    applyAccept()

    if (formatChanged) reset()

    // Repaint, since the controls on each page differ by tool: arrows for
    // reordering, checkboxes for choosing, turn buttons for rotating.
    if (!formatChanged && order.length) drawPages()

    result.textContent = order.length
      ? modes[currentMode()].hint
      : say("js.start_hint")
  })
}

// Reloading or closing the tab throws away everything open, and there is no
// copy anywhere else: the files never left this browser, which is the point
// of the site but also means a stray Ctrl+R costs the reader all their work.
//
// The browser shows its own wording here and ignores ours, which is
// deliberate on their part: a page cannot be allowed to write its own text
// into a dialogue that looks like it came from the browser. So there is
// nothing to translate.
window.addEventListener("beforeunload", (event) => {
  if (order.length === 0 && chosenImages.length === 0) return
  event.preventDefault()
  // Older browsers want a returned string rather than the default prevented.
  event.returnValue = ""
})

picker.addEventListener("change", async () => {
  await openFiles(Array.from(picker.files))
  // Let the same file be chosen again later.
  picker.value = ""
})

/**
 * What to show the reader when something failed.
 *
 * The worker throws translation keys rather than sentences, since it runs
 * without a page and cannot look words up. Anything that is not a key, such
 * as a browser error about memory, is shown as it came: an unhelpful message
 * beats a blank readout.
 */
function reasonFor(error) {
  const raw = String(error?.message || error)

  // A browser that passed the checks in support.js but is still missing
  // something a library needs fails with one of these. Telling the reader to
  // update is more use to them than the engine's own wording.
  if (/is not a function|is not defined|is not a constructor|Unexpected token|SyntaxError/.test(raw)) {
    return say("js.old_browser")
  }

  if (!raw.startsWith("js.")) return raw

  // A key may carry values after bars, in the order the sentence needs them.
  const [key, ...values] = raw.split("|")
  const named = {
    "js.error.image_unreadable": ["name"],
    "js.error.not_image": ["name"],
    "js.error.page_missing": ["page", "total"],
    "js.error.cut_between": ["max"],
  }[key]

  if (!named) return say(key)

  const fields = {}
  named.forEach((name, at) => {
    // An empty filename means the file arrived without one.
    fields[name] =
      values[at] || (name === "name" ? say("js.error.that_file") : values[at])
  })
  return say(key, fields)
}

/**
 * Whether there is room for another file, in plain words.
 *
 * Merge is the one tool that adds to what is already open, so it is the one
 * where somebody can run out of room mid job. Saying "add more files" when
 * there is no room left for any is worse than saying nothing.
 */
function roomLeft() {
  const spare = LIMITS.maxTotal - loadedBytes

  if (files.size >= MAX_FILES) {
    return say("js.room.most_files", { max: MAX_FILES })
  }
  if (spare <= 0) {
    return say("js.error.no_room")
  }
  if (spare < LIMITS.maxTotal * 0.15) {
    return say("js.room.about", { size: formatSize(spare) })
  }
  return say("js.room.more")
}

/**
 * What to say about files that turned out not to be PDFs.
 *
 * Named individually up to a point, since knowing which one failed is the
 * useful part, and counted beyond that so the line stays readable.
 */
function refusalOf(names, kind = "pdf") {
  const one = say(`js.kind.${kind}.one`)
  const many = say(`js.kind.${kind}.many`)
  if (names.length === 1) return say("js.refused.one", { name: names[0], kind: one })
  if (names.length <= 3) return say("js.refused.few", { names: names.join(", "), kinds: many })
  return say("js.refused.many", { count: names.length, kinds: many })
}

/** Open a list of files, however the user gave them to us. */
async function openFiles(chosen) {
  if (chosen.length === 0) return

  // Merge and images to PDF both add to what is already open, so the limit
  // covers everything held, not only this batch. Without counting what was
  // there, adding pictures a few at a time slipped past the limit and a
  // phone could run out of memory building the PDF.
  const adding = currentMode() === "merge" || currentMode() === "frimages"
  const held = currentMode() === "frimages"
    ? chosenImages.reduce((sum, image) => sum + image.bytes.byteLength, 0)
    : loadedBytes
  const heldCount = currentMode() === "frimages" ? chosenImages.length : files.size

  if (adding && heldCount + chosen.length > MAX_FILES) {
    result.textContent = say("js.limit.too_many", {
      count: heldCount + chosen.length,
      max: MAX_FILES,
    })
    return
  }

  const check = checkSelection(chosen, adding ? held : 0)
  if (!check.ok) {
    result.textContent = check.reason
    return
  }
  if (check.warning) result.textContent = check.warning

  if (currentMode() === "frimages") {
    await addImages(chosen)
    return
  }

  // Merge adds to what is already there. The single file tools replace it.
  if (currentMode() !== "merge") reset()

  downloadBtn.disabled = true
  paintLamps()
  working(true)

  // Files the name lied about. Reported at the end rather than as each one
  // is met, or the summary line that follows the loop simply overwrites the
  // complaint and the reader is told nothing happened when nothing did.
  const refused = []

  try {
    for (const file of chosen) {
      result.textContent = say("js.opening", { name: file.name })
      const bytes = await file.arrayBuffer()

      // The name can say anything, so check what the file actually is.
      if (!looksLikePdf(bytes)) {
        refused.push(file.name)
        continue
      }

      loadedBytes += bytes.byteLength

      // pdf.js needs its own copy because the worker takes ownership of the
      // buffer it is given.
      const forRendering = bytes.slice(0)

      const loaded = await call("load", { bytes }, [bytes])
      files.set(loaded.id, file.name)

      for (let page = 1; page <= loaded.pageCount; page++) {
        order.push({
          doc: loaded.id,
          page,
          rotate: 0,
          key: `${loaded.id}:${page}`,
        })
      }

      // Opened before the grid is drawn, so the placeholders that come into
      // view have a document to draw their page from.
      await openForDrawing(loaded.id, forRendering)
      drawPages()
    }

    // Nothing opened, so say why rather than reporting nought pages as
    // though the job had been done.
    if (order.length === 0) {
      result.textContent = refused.length
        ? refusalOf(refused)
        : say("js.error.nothing_opened_pdf")
      paintLamps()
      return
    }

    downloadBtn.disabled = false
    // The size as well as the count, since the limit is quoted in megabytes
    // and someone near it has no way to tell how close they are otherwise.
    result.textContent =
      say("js.loaded", { pages: count(order.length, "page"), size: formatSize(loadedBytes) }) +
      (refused.length
        ? refusalOf(refused)
        : currentMode() === "merge"
          ? roomLeft()
          : modes[currentMode()].hint)
    paintLamps()
  } catch (error) {
    result.textContent = reasonFor(error)
  } finally {
    // In a finally, so a file that fails to open does not leave the whole
    // page stuck showing an hourglass.
    working(false)
  }
}

// Clearing everything and going back to an empty page. Picking the wrong
// file otherwise leaves reloading as the only way out.
startOver?.addEventListener("click", () => {
  reset()
  // The starting hint, not the mode's working hint: "Add more files" makes
  // no sense on a page that has just been emptied.
  result.textContent = say("js.start_hint")

  // Emptying the panel makes the page much shorter, and the browser deals
  // with that by dropping the scroll position, sometimes to the top.
  //
  // Where you were is where you should stay, so the position is put back.
  // Scrolling somewhere sensible instead was worse: pressing a button and
  // being moved is jarring however good the destination, and the reader was
  // usually looking at the panel already.
  //
  // Only nudged back if the browser has actually moved you, and only as far
  // as the shorter page now allows.
  const wasAt = window.scrollY
  requestAnimationFrame(() => {
    if (Math.abs(window.scrollY - wasAt) < 2) return
    const bottom = document.documentElement.scrollHeight - window.innerHeight
    window.scrollTo({ top: Math.min(wasAt, Math.max(0, bottom)), behavior: "auto" })
  })
})

// Dropping files anywhere on the page opens them, the same as choosing them.
acceptDroppedFiles(
  document.body,
  (dropped) => openFiles(dropped),
  (over) => {
    document.body.classList.toggle("drag-over", over)
    if (over) result.textContent = say("js.drop_here")
  },
)

// Dragging thumbnails reorders them, alongside the arrow buttons. Only on
// the tools that put pages in an order: on the rest a page cannot be moved,
// so it must not lift and follow the pointer as though it could.
makeReorderable(
  pagesEl,
  (from, to) => {
    // Images to PDF keeps its pictures in a list of its own, not in `order`.
    // Its instructions say to drag them into order, so dragging has to work
    // there too, not only the arrows.
    if (currentMode() === "frimages") {
      const moved = chosenImages.splice(from, 1)[0]
      chosenImages.splice(to, 0, moved)
      drawImages()
      result.textContent = say("js.order_updated")
      return
    }
    const moved = order.splice(from, 1)[0]
    order.splice(to, 0, moved)
    drawPages()
    result.textContent = say("js.order_updated")
  },
  () => currentMode() === "frimages" || modes[currentMode()].controls === "move",
)

/**
 * Let go of a pdf.js document and everything it holds.
 *
 * destroy() rather than cleanup(): cleanup only drops cached page data and
 * keeps the parsed document alive, so every file ever opened in the tab
 * stayed in memory. Guarded, because a throw here would stop reset() half
 * way and leave the page in a state that is neither old nor new.
 */
function release(pdf) {
  try {
    Promise.resolve(pdf.destroy()).catch(() => {})
  } catch {
    // Already gone, which is the outcome wanted.
  }
}

function reset() {
  // Thumbnails still being drawn belong to the files being cleared away.
  generation++
  waiting.length = 0
  queued.clear()
  watcher?.disconnect()

  loadedBytes = 0
  chosenImages = []
  for (const pdf of renderCache.values()) release(pdf)
  renderCache.clear()
  for (const id of files.keys()) call("close", { id })
  files.clear()
  thumbnails.clear()
  for (const pdf of rendered.values()) release(pdf)
  rendered.clear()
  marked.clear()
  order = []
  pagesEl.replaceChildren()
  downloadBtn.disabled = true
  paintLamps()
}

/**
 * Open a file for drawing. The pages themselves are drawn later, as they
 * come into view.
 *
 * Kept so a page can be drawn again at full size when someone looks closer,
 * and for exporting pages as images, without parsing the file a second time.
 */
async function openForDrawing(docId, bytes) {
  const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false })
  const pdf = await task.promise
  rendered.set(docId, pdf)
}

// --- thumbnails, drawn as they come into view ----------------------------
//
// Drawing every page up front made a long document slow to open and held a
// canvas for every page whether or not anyone scrolled to it, and redrawing
// the whole grid after each one made it slower still the longer it got.
// Instead each placeholder is watched, and a page is drawn once it is close
// to the screen. One at a time, so scrolling fast through a long document
// queues the pages rather than starting hundreds of renders at once.

// Bumped by reset(), so a drawing that finishes after its file was cleared
// away is thrown out rather than put into the new one.
let generation = 0

// Keys waiting to be drawn, in the order they were seen, and every key ever
// queued since the last reset so none is drawn twice.
const waiting = []
const queued = new Set()
let drawingNow = false

// Starts a little before the page is on screen, so it is usually ready by
// the time the reader gets there. Browsers without the observer, which are
// very old ones, simply draw every page.
const watcher =
  "IntersectionObserver" in window
    ? new IntersectionObserver(
        (seen) => {
          for (const item of seen) {
            if (!item.isIntersecting) continue
            watcher.unobserve(item.target)
            wantThumbnail(item.target.dataset.key)
          }
        },
        { rootMargin: "400px 0px" },
      )
    : null

function wantThumbnail(key) {
  if (!key || thumbnails.has(key) || queued.has(key)) return
  queued.add(key)
  waiting.push(key)
  drawWaiting()
}

async function drawWaiting() {
  if (drawingNow) return
  drawingNow = true
  try {
    while (waiting.length) await drawThumbnail(waiting.shift())
  } finally {
    drawingNow = false
  }
}

async function drawThumbnail(key) {
  const [docId, n] = key.split(":").map(Number)
  const pdf = rendered.get(docId)
  if (!pdf) return
  const startedIn = generation

  try {
    const page = await pdf.getPage(n)
    const viewport = page.getViewport({ scale: 0.3 })

    const canvas = document.createElement("canvas")
    canvas.width = viewport.width
    canvas.height = viewport.height

    await page.render({
      canvasContext: canvas.getContext("2d"),
      viewport,
    }).promise

    if (startedIn !== generation || !rendered.has(docId)) return
    thumbnails.set(key, canvas)
    placeThumbnail(key, canvas)
  } catch {
    // A page pdf.js cannot draw, or a file cleared away mid drawing. The
    // placeholder stays, and the page itself is still saved correctly, since
    // saving goes through pdf-lib rather than through this drawing.
  }
}

/** Put a finished thumbnail into its slot without rebuilding the grid. */
function placeThumbnail(key, canvas) {
  const box = Array.from(pagesEl.children).find((child) => child.dataset.key === key)
  const entry = order.find((item) => item.key === key)
  if (!box || !entry) return
  styleThumbnail(canvas, entry)
  box.querySelector(".thumb")?.replaceChildren(canvas)
}

/**
 * Dim or turn a thumbnail to match what will happen to its page.
 *
 * On the delete tool a chosen page is dimmed, since it is going. On the
 * extract tool it is the other way round: the chosen pages are the ones
 * kept, so everything else is dimmed.
 */
function styleThumbnail(canvas, entry) {
  const mode = currentMode()
  const bright =
    modes[mode].controls !== "select" || (mode === "extract") === marked.has(entry.key)
  canvas.style.opacity = bright ? "1" : "0.4"
  canvas.style.transform = entry.rotate ? `rotate(${entry.rotate}deg)` : ""
}

/**
 * Put a rendered page in a fixed size box.
 *
 * Pages are not all the same shape, and letting each thumbnail keep its own
 * height made the row ragged: a landscape page sat shorter than a portrait
 * one, so the name and the arrows underneath it rode up. The box is a fixed
 * size and the page is centred inside it.
 */
function inThumb(inner) {
  const thumb = document.createElement("div")
  thumb.className = "thumb"
  thumb.appendChild(inner)
  return thumb
}

// Rebuild the grid from `order`, wrapping each thumbnail in its controls.
function drawPages() {
  const kind = modes[currentMode()].controls
  pagesEl.replaceChildren()
  // The old boxes are gone. Placeholders in the new grid are watched below.
  watcher?.disconnect()

  order.forEach((entry, position) => {
    const canvas = thumbnails.get(entry.key)

    const box = document.createElement("div")
    box.dataset.position = String(position)
    // Identifies this page across a rebuild, so a move can be animated from
    // where the page was to where it now is.
    box.dataset.key = entry.key

    // Dragging moves pages, so a drag must not be read as a text selection.
    if (kind === "move") box.style.touchAction = "none"

    // Marked whether or not the picture has arrived yet, so a page chosen
    // before its thumbnail was drawn still shows as chosen.
    if (kind === "select" && marked.has(entry.key)) box.classList.add("marked")

    if (canvas) {
      styleThumbnail(canvas, entry)
      box.appendChild(inThumb(canvas))
    } else {
      const placeholder = document.createElement("div")
      placeholder.className = "placeholder"
      box.appendChild(inThumb(placeholder))
      if (watcher) watcher.observe(box)
      else wantThumbnail(entry.key)
    }

    const label = document.createElement("div")
    label.className = "num"
    label.textContent = files.size > 1
      ? `${shortName(files.get(entry.doc))} p${entry.page}`
      : String(entry.page).padStart(2, "0")
    box.appendChild(label)

    if (kind === "move") {
      const controls = document.createElement("div")
      controls.className = "page-controls"
      controls.append(
        moveButton("left", position, position - 1, position === 0),
        moveButton("right", position, position + 1, position === order.length - 1),
      )
      box.appendChild(controls)
    } else if (kind === "turn") {
      const controls = document.createElement("div")
      controls.className = "page-controls"
      controls.append(turnButton(entry, -90), turnButton(entry, 90))
      box.appendChild(controls)
    } else if (kind === "select") {
      box.style.cursor = "pointer"
      box.addEventListener("click", () => {
        if (marked.has(entry.key)) marked.delete(entry.key)
        else marked.add(entry.key)
        drawPages()
        reportSelection()
      })
    }

    // A button rather than a click on the page itself: on the delete and
    // extract tools clicking already means "choose this one", and one
    // gesture cannot carry two meanings.
    box.appendChild(zoomButton(entry, label.textContent))

    pagesEl.appendChild(box)
  })
}

/** The button that opens a page large enough to read. */
function zoomButton(entry, caption) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "zoom"
  button.dataset.tip = say("js.look_closer")
  button.setAttribute("aria-label", say("js.look_closer_at", { name: caption }))
  button.textContent = "+"
  button.addEventListener("click", (event) => {
    event.stopPropagation()
    openViewer(entry, caption)
  })
  return button
}

/**
 * Show one page big, over the rest of the site.
 *
 * A thumbnail is small enough that two pages of similar text look alike, so
 * there has to be a way to check which is which. The page is already
 * rendered, so this copies that canvas rather than reading the file again.
 */
async function openViewer(entry, caption) {
  const backdrop = document.createElement("div")
  backdrop.className = "viewer"
  backdrop.setAttribute("role", "dialog")
  backdrop.setAttribute("aria-modal", "true")
  backdrop.setAttribute("aria-label", caption)

  const big = document.createElement("canvas")
  if (entry.rotate) big.style.transform = `rotate(${entry.rotate}deg)`

  const name = document.createElement("p")
  name.className = "viewer-name"
  name.textContent = caption

  const close = document.createElement("button")
  close.type = "button"
  close.className = "chip"
  close.textContent = say("js.close")

  const panel = document.createElement("div")
  panel.className = "viewer-panel"
  panel.append(big, name, close)
  backdrop.append(panel)

  const shut = () => {
    backdrop.remove()
    document.removeEventListener("keydown", onKey)
  }
  const onKey = (event) => {
    if (event.key === "Escape") shut()
  }

  close.addEventListener("click", shut)
  // The darkened area closes it, the page itself does not.
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) shut()
  })
  document.addEventListener("keydown", onKey)

  document.body.append(backdrop)
  close.focus()

  // Drawn after the panel is on screen, so the viewer opens at once and the
  // page arrives a moment later rather than everything waiting on the render.
  const pdf = rendered.get(entry.doc)
  if (!pdf) return

  const source = thumbnails.get(entry.key)
  if (source) {
    // The thumbnail first, stretched, so there is something to look at
    // immediately. The real render replaces it below.
    big.width = source.width
    big.height = source.height
    big.getContext("2d").drawImage(source, 0, 0)
  }

  const page = await pdf.getPage(entry.page)

  // Sized to the window rather than to a fixed scale, so the page fills the
  // space available on a large screen and still fits on a small one.
  const natural = page.getViewport({ scale: 1 })
  const room = Math.min(window.innerWidth * 0.85, 900)
  const scale = Math.min(room / natural.width, (window.innerHeight * 0.72) / natural.height)
  const viewport = page.getViewport({ scale: Math.max(scale, 0.5) })

  // The viewer may have been closed while the page was rendering.
  if (!backdrop.isConnected) return

  big.width = viewport.width
  big.height = viewport.height
  await page.render({ canvasContext: big.getContext("2d"), viewport }).promise
}

function shortName(name = "file") {
  const stem = name.replace(/\.pdf$/i, "")
  return stem.length > 12 ? stem.slice(0, 11) + "…" : stem
}

/**
 * What to call the file the reader is about to save.
 *
 * Built from what they opened, so the download lands in their folder next to
 * the original and reads as belonging to it. A merge of several files says so
 * rather than silently taking the name of whichever happened to be first,
 * which looked like the others had been lost.
 *
 * Kept short and free of anything a file system objects to: some of these
 * names come from the file the reader chose, and a name can contain
 * characters that are fine inside a PDF and not fine as a filename.
 */
function outputName(suffix, extension = ".pdf") {
  const names = [...files.values()]

  let stem
  if (names.length === 0) {
    stem = "document"
  } else if (names.length === 1) {
    stem = names[0].replace(/\.pdf$/i, "")
  } else {
    // Named after the first, with a count, so several merges of different
    // files do not all arrive as the same name and overwrite each other.
    stem = `${names[0].replace(/\.pdf$/i, "")}-and-${names.length - 1}-more`
  }

  return safeName(stem) + suffix + extension
}

/** Strip anything a file system will not take, and keep the name short. */
function safeName(stem) {
  const cleaned = stem
    // Path separators, and the characters Windows reserves.
    .replace(/[\\/:*?"<>|]+/g, "-")
    // Control characters, which no operating system wants in a name.
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .replace(/\s+/g, " ")
    // A leading dot hides the file on Unix, and a trailing dot or space is
    // silently dropped by Windows, which turns two names into one.
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 60)

  return cleaned || "document"
}

/**
 * Redraw the pages, sliding each one from where it was.
 *
 * The grid is rebuilt from scratch on every change, so a page that moves
 * simply appears somewhere else and you cannot tell whether the click did
 * anything. This records where every page sat, rebuilds, then animates each
 * one from its old place to its new one.
 *
 * The technique is to apply the inverse of the movement as a transform and
 * then remove it, so the browser animates the difference. Nothing is
 * measured twice and no positions are calculated by hand.
 */
function drawPagesMoving() {
  const before = new Map()
  for (const box of pagesEl.children) {
    before.set(box.dataset.key, box.getBoundingClientRect())
  }

  drawPages()

  if (wantsLessMotion) return

  for (const box of pagesEl.children) {
    const was = before.get(box.dataset.key)
    if (!was) continue

    const now = box.getBoundingClientRect()
    const dx = was.left - now.left
    const dy = was.top - now.top
    if (!dx && !dy) continue

    box.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
      { duration: 320, easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" },
    )
  }
}

function moveButton(direction, from, to, disabled) {
  const button = document.createElement("button")
  button.className = "mini"
  button.textContent = direction === "left" ? "<" : ">"
  button.dataset.tip = direction === "left" ? say("js.move_earlier") : say("js.move_later")
  button.disabled = disabled
  button.addEventListener("click", () => {
    const moved = order.splice(from, 1)[0]
    order.splice(to, 0, moved)
    drawPagesMoving()
    result.textContent = say("js.order_updated")
  })
  return button
}

function turnButton(entry, amount) {
  const button = document.createElement("button")
  button.className = "mini"
  button.dataset.tip = amount < 0 ? say("js.turn_left") : say("js.turn_right")
  button.textContent = amount < 0 ? "↶" : "↷"
  button.addEventListener("click", () => {
    entry.rotate = (entry.rotate + amount + 360) % 360
    drawPages()
    const turned = order.filter((item) => item.rotate !== 0).length
    result.textContent = turned
      ? say("js.rotated", { turned, total: order.length })
      : say("js.none_rotated")
  })
  return button
}

function reportSelection() {
  const mode = currentMode()
  if (mode === "extract") {
    result.textContent = say("js.keeping", { marked: marked.size, total: order.length })
  } else if (mode === "remove") {
    result.textContent = say("js.removing", { marked: marked.size, total: order.length })
  } else {
    result.textContent = modes[mode].hint
  }
}

// Hand bytes to the browser as a download. Nothing is uploaded: the URL
// points at memory in this tab.
//
// The URL is released a while later rather than straight after the click.
// The click only starts the download, and Firefox and Safari read the blob
// afterwards, so releasing it at once can leave them with nothing to save.
// The link is put in the page for the click, which older Firefox requires.
const RELEASE_AFTER_MS = 60 * 1000

function save(bytes, filename, type) {
  const blob = new Blob([bytes], { type })
  const url = URL.createObjectURL(blob)

  const link = document.createElement("a")
  link.href = url
  link.download = filename
  link.hidden = true
  document.body.append(link)
  link.click()
  link.remove()

  setTimeout(() => URL.revokeObjectURL(url), RELEASE_AFTER_MS)
}

async function downloadSplit() {
  const splitMode = document.querySelector('input[name="split"]:checked').value
  const after = Number(document.querySelector("#split-after").value)
  const size = Number(document.querySelector("#split-size").value)

  const ranges = splitRanges({ pageCount: order.length, mode: splitMode, after, size })
  // The parts inside the zip are numbered from this, so it is the file's own
  // name rather than the "and 2 more" form: split takes one file at a time.
  const stem = safeName(
    (files.values().next().value || "document.pdf").replace(/\.pdf$/i, ""),
  )

  // Range positions refer to the workspace order, so any reordering or
  // rotation the user did is carried into the parts.
  const parts = ranges.map((positions, index) => ({
    name: `${stem}-${index + 1}.pdf`,
    items: positions.map((position) => {
      const { doc, page, rotate } = order[position - 1]
      return { doc, page, rotate }
    }),
  }))

  result.textContent = say("js.building_files", { files: count(parts.length, "file") })
  const zip = await call("splitToZip", { parts, zipName: `${stem}-split.zip` })

  save(zip.bytes, zip.name, "application/zip")
  result.textContent = say("js.saved_zip", { files: count(zip.fileCount, "file"), name: zip.name })
}

downloadBtn.addEventListener("click", async () => {
  if (order.length === 0 && chosenImages.length === 0) return

  const special = {
    split: downloadSplit,
    toimages: downloadPdfToImages,
    frimages: downloadImagesToPdf,
  }[currentMode()]

  if (special) {
    working(true)
    try {
      await special()
    } catch (error) {
      result.textContent = reasonFor(error)
    } finally {
      working(false)
    }
    return
  }

  const mode = modes[currentMode()]
  const items = mode.items()

  if (items.length === 0) {
    result.textContent = mode.empty
    return
  }

  working(true)
  try {
    result.textContent = say("js.building")
    const { bytes } = await call("build", {
      items: items.map(({ doc, page, rotate }) => ({ doc, page, rotate })),
    })

    save(bytes, outputName(mode.suffix), "application/pdf")
    result.textContent = say("js.saved_pages", { pages: count(items.length, "page") })
  } catch (error) {
    result.textContent = reasonFor(error)
  } finally {
    working(false)
  }
})

// --- images to PDF -----------------------------------------------------

async function addImages(chosen) {
  // Files that are not images. Collected rather than abandoning the batch on
  // the first one: nine good photographs and one stray text file should give
  // you nine photographs, not nothing.
  const refused = []

  for (const file of chosen) {
    const bytes = new Uint8Array(await file.arrayBuffer())

    // Check what the file really is, since a name can lie about its contents.
    if (!imageKind(bytes)) {
      refused.push(file.name)
      continue
    }

    chosenImages.push({ name: file.name, bytes })
  }

  if (chosenImages.length === 0) {
    result.textContent = refused.length
      ? refusalOf(refused, "image")
      : say("js.error.nothing_opened_image")
    paintLamps()
    return
  }

  downloadBtn.disabled = false
  drawImages()
  paintLamps()
  const imageBytes = chosenImages.reduce((sum, i) => sum + i.bytes.byteLength, 0)
  result.textContent =
    say("js.loaded_images", { images: count(chosenImages.length, "image"), size: formatSize(imageBytes) }) +
    (refused.length ? " " + refusalOf(refused, "image") : "")
}

function drawImages() {
  pagesEl.replaceChildren()

  chosenImages.forEach((image, position) => {
    const box = document.createElement("div")
    box.dataset.position = String(position)
    // Dragging moves pictures, so a drag must not scroll the page instead.
    box.style.touchAction = "none"

    // A blob URL points at memory in this tab. Nothing is uploaded.
    const preview = document.createElement("img")
    // The browser's own image dragging would carry the picture off as a
    // file instead of letting the page reorder it.
    preview.draggable = false
    const url = URL.createObjectURL(new Blob([image.bytes]))
    preview.src = url
    preview.addEventListener("load", () => URL.revokeObjectURL(url))
    box.appendChild(inThumb(preview))

    const label = document.createElement("div")
    label.className = "num"
    label.textContent = shortName(image.name)
    box.appendChild(label)

    const controls = document.createElement("div")
    controls.className = "page-controls"
    controls.append(
      imageMoveButton(position, position - 1, "<", position === 0),
      imageMoveButton(position, position + 1, ">", position === chosenImages.length - 1),
    )
    box.appendChild(controls)

    pagesEl.appendChild(box)
  })
}

function imageMoveButton(from, to, label, disabled) {
  const button = document.createElement("button")
  button.className = "mini"
  button.textContent = label
  button.disabled = disabled
  button.addEventListener("click", () => {
    const moved = chosenImages.splice(from, 1)[0]
    chosenImages.splice(to, 0, moved)
    drawImages()
  })
  return button
}

async function downloadImagesToPdf() {
  const fit = document.querySelector('input[name="fit"]:checked').value

  result.textContent = say("js.building")
  const { bytes, pageCount } = await call("imagesToPdf", { images: chosenImages, fit })

  // Named after the pictures that went in, not a fixed "images.pdf" that
  // every run of the tool would produce and each one overwrite the last.
  const first = chosenImages[0]?.name.replace(/\.(jpe?g|png)$/i, "") || "images"
  const stem =
    chosenImages.length > 1 ? `${first}-and-${chosenImages.length - 1}-more` : first

  save(bytes, safeName(stem) + ".pdf", "application/pdf")
  result.textContent = say("js.saved_pdf", { count: pageCount })
}

// --- PDF to images -----------------------------------------------------

// What each export format is called and how the browser encodes it. JPEG
// quality 0.92 is the browser's own default, made explicit: sharp text with
// files a fraction of the PNG size.
const IMAGE_FORMATS = {
  jpg: { extension: "jpg", type: "image/jpeg", quality: 0.92 },
  png: { extension: "png", type: "image/png" },
}

async function downloadPdfToImages() {
  const scale = Number(document.querySelector("#export-scale").value)
  const format =
    IMAGE_FORMATS[document.querySelector("#export-format")?.value] || IMAGE_FORMATS.jpg
  const stem = safeName(
    (files.values().next().value || "document.pdf").replace(/\.pdf$/i, ""),
  )

  // Rendering needs a canvas, which a plain worker does not have, so this
  // runs on the main thread. Each page is drawn then released before the
  // next, to keep only one full size canvas in memory at a time.
  const images = []
  for (const [position, entry] of order.entries()) {
    result.textContent = say("js.rendering", { n: position + 1, total: order.length })
    const bytes = await renderPageImage(entry, scale, format)
    images.push({
      name: `${stem}-${String(position + 1).padStart(3, "0")}.${format.extension}`,
      bytes,
    })
  }

  // Handed over rather than copied. Copying held every picture twice while
  // the zip was being built beside them, so three times the export in all;
  // transferring leaves the pictures and the zip, which is the least this
  // can be done in while the whole zip has to exist before it is saved.
  const zip = await call(
    "zipImages",
    { images, zipName: `${stem}-images.zip` },
    images.map((image) => image.bytes.buffer),
  )
  save(zip.bytes, zip.name, "application/zip")
  result.textContent = say("js.saved_images", { count: zip.fileCount, name: zip.name })
}

async function renderPageImage(entry, scale, format) {
  // The document opened for the thumbnails, so the file is not parsed twice.
  // Only if that is missing is it fetched back from the worker.
  let pdf = rendered.get(entry.doc) || renderCache.get(entry.doc)
  if (!pdf) {
    const { bytes } = await call("bytesOf", { id: entry.doc })
    const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false })
    pdf = await task.promise
    renderCache.set(entry.doc, pdf)
  }

  const page = await pdf.getPage(entry.page)
  const viewport = page.getViewport({ scale, rotation: (page.rotate + entry.rotate) % 360 })

  const canvas = document.createElement("canvas")
  canvas.width = viewport.width
  canvas.height = viewport.height
  const context = canvas.getContext("2d")

  // JPEG has no transparency, and a transparent pixel encodes as black. A
  // white sheet underneath keeps a page with no background of its own white.
  if (format.type === "image/jpeg") {
    context.fillStyle = "#fff"
    context.fillRect(0, 0, canvas.width, canvas.height)
  }

  await page.render({ canvasContext: context, viewport }).promise

  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, format.type, format.quality),
  )
  // Released now rather than whenever the collector gets to it: at the
  // largest size a page is tens of megabytes of pixels.
  canvas.width = canvas.height = 0
  return new Uint8Array(await blob.arrayBuffer())
}
