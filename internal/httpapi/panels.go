package httpapi

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/browse"
	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/sysmon"
)

// registerPanelRoutes mounts the side-panel endpoints: system stats, the file
// browser, notes, and the todo routes share pages and API clients still
// use after the panel's own checklist was removed.
func (s *Server) registerPanelRoutes(r chi.Router) {
	r.Get("/system", s.handleSystem)
	r.Get("/usage", s.handleUsage)
	r.Get("/browse", s.handleBrowse)
	r.Post("/browse/mkdir", s.handleBrowseMkdir)
	r.Get("/projects/{id}/files", s.handleFiles)
	r.Get("/projects/{id}/download", s.handleDownload)
	r.Get("/projects/{id}/preview", s.handlePreview)
	r.Get("/projects/{id}/inline", s.handleInline)
	r.Put("/projects/{id}/file", s.handleWriteFile)
	r.Get("/projects/{id}/archive-entries", s.handleArchiveEntries)
	r.Get("/projects/{id}/sqlite", s.handleSQLite)
	// A second route rather than a mode on the first, and that placement is the
	// design. See internal/httpapi/preview_render.go: /preview can only ever
	// answer with an attachment, and exactly one handler in this codebase can
	// produce an inline text/html response out of a project directory.
	r.Get("/projects/{id}/preview/render", s.handleRenderPreview)
	r.Post("/projects/{id}/upload", s.handleUpload)
	r.Post("/projects/{id}/mkdir", s.handleProjectMkdir)
	s.registerFSFileRoutes(r)
	r.Post("/clipboard", s.handleClipboard)
	r.Get("/projects/{id}/notes", s.handleGetNote)
	r.Put("/projects/{id}/notes", s.handlePutNote)
	// The note that belongs to no project. Its own pair of routes rather than
	// a magic id under /projects/: `{id}` is looked up in projects and has to
	// stay that way, and a handler that special-cases one value of a path
	// parameter is a handler somebody adds a second special case to.
	r.Get("/notes", s.handleGetGlobalNote)
	r.Put("/notes", s.handlePutGlobalNote)
	// The four below have no caller in this repository's frontend any more.
	// That is deliberate and they are deliberately still here.
	//
	// The side panel's checklist was removed — 「也不要留下 todo」 — and the
	// obvious next step is to delete the handlers, the store methods and the
	// table. Two things call them that are not the side panel. Share pages
	// count todos: `todos` is a snapshot section a manifest can ask for, so
	// deleting the rows means emptying somebody's wall. And an API token is a documented
	// way in — an agent that finishes a task can tick it off, which is the one
	// use of this that never needed a panel at all.
	//
	// So: no UI, and an API. If the wall widgets ever go, these go with them,
	// and `TodoProgressByProject` in internal/store is the thread to pull.
	r.Get("/projects/{id}/todos", s.handleListTodos)
	r.Post("/projects/{id}/todos", s.handleCreateTodo)
	r.Patch("/todos/{todoID}", s.handlePatchTodo)
	r.Delete("/todos/{todoID}", s.handleDeleteTodo)
}

func (s *Server) handleSystem(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.Sampler.Sample())
}

// usageResponse is what each session's process tree is costing right now.
type usageResponse struct {
	// Readable is false where there is no /proc to read, which is a different
	// thing from every session reading zero.
	Readable bool `json:"readable"`
	Cores    int  `json:"cores"`

	// Sessions is keyed by session id, and a session is absent rather than
	// zero when its pane has gone -- zero is a real reading.
	Sessions map[string]sysmon.Usage `json:"sessions"`
}

// handleUsage samples per-session CPU and memory.
//
// Deliberately not part of the state broadcast. That snapshot goes to every
// viewer whenever it differs from the last one, and a number that moves every
// tick would make every tick a broadcast -- the same reasoning that keeps
// LastOutputAt off the wire. This is polled by whoever is looking at it, and
// by nobody when the panel is in the background.
func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request) {
	out := usageResponse{
		Readable: sysmon.ProcReadable(),
		Cores:    runtime.NumCPU(),
		Sessions: map[string]sysmon.Usage{},
	}
	if !out.Readable {
		writeJSON(w, http.StatusOK, out)
		return
	}
	usage, err := s.sessionUsage(r.Context())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out.Sessions = usage
	writeJSON(w, http.StatusOK, out)
}

// sessionUsage is each session's process tree, by session id: what the
// monitor shows and what the chat's "系统" and alerts name.
func (s *Server) sessionUsage(ctx context.Context) (map[string]sysmon.Usage, error) {
	sessions, err := s.DB.ListSessions(ctx)
	if err != nil {
		return nil, err
	}
	infos, err := s.Tmux.List(ctx)
	if err != nil {
		// tmux being unreachable is not a reason to fail the page. The meters
		// go blank; everything else on screen is still true.
		return map[string]sysmon.Usage{}, nil
	}
	pidOf := make(map[string]int, len(infos))
	for _, i := range infos {
		pidOf[i.Name] = i.PID
	}
	panes := make(map[string]int, len(sessions))
	for _, sess := range sessions {
		if pid, ok := pidOf[sess.TmuxName]; ok && pid > 0 {
			panes[sess.ID] = pid
		}
	}
	return s.TreeSampler.Sample(panes), nil
}

func (s *Server) handleFiles(w http.ResponseWriter, r *http.Request) {
	p, err := s.DB.GetProject(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	// The project directory is the root, and browse.Resolve refuses anything
	// that leaves it — including through a symlink, which a textual prefix
	// check would happily follow.
	listing, err := browse.List(p.Path, r.URL.Query().Get("path"))
	switch {
	case errors.Is(err, browse.ErrOutsideRoot):
		writeErr(w, http.StatusForbidden, "outside the project")
		return
	case errors.Is(err, os.ErrNotExist):
		writeErr(w, http.StatusNotFound, "no such directory")
		return
	case err != nil:
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, listing)
}

// maxUploadBytes bounds one request. Generous enough for the screenshots and
// logs this exists for, small enough that a mistyped path cannot fill the disk
// before anyone notices. web/src/protocol/api.ts checks the same number as
// MAX_UPLOAD_BYTES before it reads a drop into memory; change both.
const maxUploadBytes = 256 << 20

// previewMaxBytes bounds what one click can pull off the disk.
//
// A preview is not asked for by name the way a download is -- it is what
// happens when somebody taps a row in a list of files an agent wrote, and one
// of those rows is a core dump. Without a ceiling, clicking it is a denial of
// service against the person who clicked: the server streams it, the browser
// holds it, and neither of them was told how big it was first.
//
// Eight mebibytes is chosen against what a preview is for. A screenshot off a
// 5K display is two to four megabytes of PNG, a scanned page is a few, and
// source files are kilobytes; nothing this feature exists to show is near the
// limit, and everything that would hurt is well past it. Far below
// maxUploadBytes on purpose -- an upload is a file you chose, a preview is a
// file you brushed against.
//
// The browser holds the same number, in web/src/components/panels/preview.ts,
// so it can answer instantly from the size it already has instead of starting
// a transfer to be told no. TestThePreviewBoundIsTheSameOnBothSides is what
// keeps the two from drifting.
const previewMaxBytes = 8 << 20

// previewTextBytes and previewTextLines bound the *rendering* rather than the
// transfer, and they are much smaller for a reason the byte limit does not
// cover: a browser will happily stream eight megabytes and then spend a minute
// laying it out as wrapped monospace in a 280px column. See browse.ClipText,
// which is where both bites are decided and where the line bound is argued.
//
// They were 256 KB and 4,000 lines while the viewer laid out every line it
// was given. It now draws the text in blocks the browser skips while they are
// off screen (docs/file-preview.md, "Size"), so the bound is what a person
// reads in one sitting and what find can search at a keystroke, not what a
// layout pass survives; preview-check pins the first paint and the scroll
// rate of a file at both bounds.
const (
	previewTextBytes = 2 << 20
	previewTextLines = 50000
)

// previewHexBytes is how much of a binary the viewer is given: 4,096 rows of
// sixteen bytes, a header and then some. The rest is a download away.
const previewHexBytes = 64 << 10

// handleDownload streams one file out of a project.
//
// Deliberately not http.FileServer over the project root: that would serve
// directory indexes, follow symlinks by its own rules and answer ranged
// requests for paths this code never validated. One file, resolved through the
// same containment as the listing.
func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	f, info, ok := s.openProjectFile(w, r)
	if !ok {
		return
	}
	defer f.Close()
	serveDownload(w, r, f, info)
}

func serveDownload(w http.ResponseWriter, r *http.Request, f *os.File, info os.FileInfo) {
	name := filepath.Base(f.Name())
	setAttachmentHeaders(w, name)
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// openProjectFile is the containment the download and inline routes share:
// the project, the path resolved inside it, a regular file and nothing else.
// It has answered the request when it returns false.
func (s *Server) openProjectFile(w http.ResponseWriter, r *http.Request) (*os.File, os.FileInfo, bool) {
	p, err := s.DB.GetProject(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		s.writeStoreErr(w, err)
		return nil, nil, false
	}
	abs, err := browse.Resolve(p.Path, r.URL.Query().Get("path"))
	if err != nil {
		writeBrowseErr(w, err)
		return nil, nil, false
	}
	return openRegularFile(w, abs)
}

// openRegularFile checks that abs is an existing regular file and opens it,
// writing the refusal when it is not.
func openRegularFile(w http.ResponseWriter, abs string) (*os.File, os.FileInfo, bool) {
	info, err := os.Stat(abs)
	if err != nil {
		writeErr(w, http.StatusNotFound, "no such file")
		return nil, nil, false
	}
	if info.IsDir() {
		writeErr(w, http.StatusBadRequest, "that is a directory")
		return nil, nil, false
	}
	// Regular files only, and this is not fussiness.
	//
	// Opening a FIFO for reading blocks until somebody opens the other end.
	// There is no writer, so os.Open never returns: the request goroutine and
	// its descriptor are gone for the lifetime of the process, and graceful
	// shutdown — which waits for requests in flight — never completes either.
	// Measured: one `mkfifo` in a project directory and a single click wedged
	// the test server so hard that Close() hung for the full five-minute test
	// timeout.
	//
	// `mkfifo` needs no privileges and shell scripts create them routinely, so
	// this is a thing a project directory contains, not a thing an attacker
	// must arrange. Device nodes and sockets have their own versions of the
	// same problem, and none of the four is a file anyone meant to download.
	if !info.Mode().IsRegular() {
		writeErr(w, http.StatusBadRequest, "not a regular file")
		return nil, nil, false
	}
	f, err := os.Open(abs)
	if err != nil {
		writeErr(w, http.StatusForbidden, "cannot read that file")
		return nil, nil, false
	}

	return f, info, true
}

// handleInline is the download route for the viewer's media: the same file
// with `Content-Disposition: inline`, so an <img>, a <video> or an <audio> can
// stream it, with ranges, and with no preview cap -- the browser fetches what
// it plays.
//
// The danger is the obvious one: a project's bytes, served on the panel's
// origin with a type a browser renders. So the type comes from the bytes and
// from one list (browse.MediaTypes, plus SVG decided as the text route decides
// it), and anything else is the download's octet-stream attachment, never
// anything a browser draws; TestTheInlineRouteNamesOnlyMediaTypes walks the
// list and a file of every other kind. And every inline response carries
// `Content-Security-Policy: sandbox`, so the one type on the list that can
// script -- an SVG, opened at its own URL in a tab -- is a document with an
// opaque origin and no scripts, not a page on the panel's.
//
// A PDF was the exception while the viewer embedded it in an <object>,
// because Chrome will not run its viewer in a sandboxed document. pdf.js
// reads the bytes with fetch now (docs/file-preview.md, 7a), and a response
// header that governs documents does nothing to a fetch, so there is no
// exception left.
func (s *Server) handleInline(w http.ResponseWriter, r *http.Request) {
	f, info, ok := s.openProjectFile(w, r)
	if !ok {
		return
	}
	defer f.Close()
	serveInline(w, r, f, info)
}

func serveInline(w http.ResponseWriter, r *http.Request, f *os.File, info os.FileInfo) {
	name := filepath.Base(f.Name())
	head := make([]byte, 512)
	n, _ := f.ReadAt(head, 0)
	head = head[:n]
	kind, mime := browse.SniffMedia(head, info.Size())
	if kind == browse.KindBinary {
		// The extension and an <svg element in what was read, both: an HTML
		// page saved as .svg is text, not an image, and is downloaded.
		if m, t := browse.SniffMarkup(name, head); m == browse.MarkupSVG && bytes.Contains(bytes.ToLower(head), []byte("<svg")) {
			kind, mime = browse.KindImage, t
		}
	}
	if !inlineType(mime) {
		setAttachmentHeaders(w, name)
		http.ServeContent(w, r, name, info.ModTime(), f)
		return
	}
	w.Header().Set("Content-Disposition",
		`inline; filename="`+asciiFilename(name)+`"; filename*=UTF-8''`+rfc5987(name))
	w.Header().Set("Content-Type", mime)
	// nosniff comes from securityHeaders, on every response. Its CSP is
	// replaced here, not added to: a sandbox with nothing to load beyond
	// itself. Nothing frames it -- <img>, <video> and <audio> are not frames
	// -- so it keeps the panel's frame-ancestors 'none'. It was 'self' for
	// the <object> a PDF used to be drawn in, and went with it.
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'")
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// inlineType is the inline route's allow list: the media SniffMedia names, and
// SVG. Nothing else is served inline.
func inlineType(mime string) bool {
	return mime == "image/svg+xml" || slices.Contains(browse.MediaTypes, mime)
}

// setAttachmentHeaders names a file for the browser and forbids it from
// deciding the bytes are a page.
//
// Both forms of the filename, per RFC 6266.
//
// `filename` is ISO-8859-1 by specification, so putting raw UTF-8 in it leaves
// the result to the browser: Chromium usually guesses UTF-8 and Firefox has
// historically read it as Latin-1, which turns a CJK name into mojibake on the
// way to the disk. `filename*` says the encoding out loud. Old clients that do
// not understand it fall back to the quoted one, which is why both are sent
// rather than only the correct one.
//
// A filename is attacker-controlled the moment an agent writes one, so the
// fallback drops everything outside printable ASCII -- a raw CR in a header is
// a response-splitting bug -- and the encoder escapes everything that is not
// an RFC 5987 attr-char. url.PathEscape is not a substitute: it leaves ';' and
// ',' alone, and ';' is the parameter separator.
//
// The content type is the other half, and it is why the preview endpoint
// shares this rather than sending something a browser would render. Both
// endpoints serve whatever an agent happened to write, HTML included, on the
// panel's own origin. Nothing here is ever offered inline: the preview hands
// the bytes to fetch(), and what they are is decided from a type this server
// picked off a whitelist.
func setAttachmentHeaders(w http.ResponseWriter, name string) {
	w.Header().Set("Content-Disposition",
		`attachment; filename="`+asciiFilename(name)+`"; filename*=UTF-8''`+rfc5987(name))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
}

// handlePreview answers "what is in this file" without committing to reading
// all of it.
//
// One endpoint rather than two, and bytes rather than JSON. The kind has to be
// decided from the content (browse.SniffMagic), which means the server is
// already holding the head of the file at the moment it knows the answer -- so
// it says what it found in a header and sends what it read, and the browser
// makes one request instead of asking what the file is and then asking for it.
// Base64 in a JSON envelope was the alternative, and it is a third larger for
// the only two kinds that need it.
func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request) {
	f, info, ok := s.openProjectFile(w, r)
	if !ok {
		return
	}
	defer f.Close()
	servePreview(w, r, f.Name(), f, info)
}

func servePreview(w http.ResponseWriter, r *http.Request, abs string, f *os.File, info os.FileInfo) {

	head := make([]byte, 512)
	n, err := io.ReadFull(f, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	head = head[:n]
	name := filepath.Base(abs)

	if kind, mime := browse.SniffMedia(head, info.Size()); kind != browse.KindBinary {
		// A zip that is a presentation is drawn rather than listed. Asked
		// only of a zip, so nothing else pays for reading a directory.
		if kind == browse.KindArchive && browse.IsPresentation(f, info.Size(), head) {
			kind = browse.KindSlides
		}
		// The viewer asks with meta=1 and streams a medium from the inline
		// route, so here it wants the kind and nothing else -- and no cap,
		// because nothing is read. Video and audio are answered the same way
		// either way: a tab that predates them treats an unknown kind as one
		// it cannot draw, and has no use for the bytes.
		// An archive and a database likewise: the viewer reads them from
		// their listing routes, and their bytes are nothing to draw. A deck
		// is read whole from the download route by the viewer, which draws
		// it in the browser.
		if r.URL.Query().Get("meta") == "1" || kind == browse.KindVideo || kind == browse.KindAudio ||
			kind == browse.KindArchive || kind == browse.KindSQLite || kind == browse.KindSlides {
			setAttachmentHeaders(w, name)
			w.Header().Set("X-Preview-Kind", string(kind))
			w.Header().Set("X-Preview-Type", mime)
			w.WriteHeader(http.StatusOK)
			return
		}
		// Half a picture draws nothing, so these are the kinds the ceiling
		// refuses outright rather than truncating.
		if info.Size() > previewMaxBytes {
			writeErr(w, http.StatusRequestEntityTooLarge,
				fmt.Sprintf("%d bytes is past the %d-byte preview limit; download it instead",
					info.Size(), previewMaxBytes))
			return
		}
		setAttachmentHeaders(w, name)
		w.Header().Set("X-Preview-Kind", string(kind))
		w.Header().Set("X-Preview-Type", mime)
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		// LimitReader as well as the Stat above. An agent may be writing this
		// file right now, so the size that was checked is not the size that
		// arrives: the check is a courtesy, the limit is the enforcement.
		_, _ = io.Copy(w, io.LimitReader(f, previewMaxBytes))
		return
	}

	// Text is truncated rather than refused, which is what makes a
	// two-gigabyte log worth clicking at all: the part anybody wants is the
	// top, and the budget below is the only part of it ever read.
	rest, err := io.ReadAll(io.LimitReader(f, previewTextBytes+1-int64(len(head))))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	buf := append(head, rest...)
	more := len(buf) > previewTextBytes
	if more {
		buf = buf[:previewTextBytes]
	}
	text, truncated := browse.ClipText(buf, more, previewTextLines)
	// Text in another encoding -- UTF-16 with its mark, Latin-1 -- is decoded
	// here so the browser sees UTF-8 like any other text, and the header names
	// what it was. Decoded from the bytes as read and cut afterwards: the line
	// cap counts 0x0A bytes, and in UTF-16 that byte is inside characters as
	// well as newlines (U+010A, all of Gurmukhi), so counted before decoding a
	// file of them was cut thousands of lines early.
	encoding := ""
	if !browse.Readable(text) {
		if dec, enc, ok := browse.Decode(buf, more); ok {
			// As UTF-8, Latin-1 grows by up to double and UTF-16 by up to half
			// again; the budget is the same either way, so a file under it can
			// come out over it.
			decMore := more
			if len(dec) > previewTextBytes {
				dec, decMore = dec[:previewTextBytes], true
			}
			text, truncated = browse.ClipText(dec, decMore, previewTextLines)
			encoding = enc
		}
	}
	if !browse.Readable(text) {
		// Not text and none of the kinds above: the viewer shows its bytes,
		// offset and hex and ASCII, so a binary is something to look at
		// rather than a sentence. The first previewHexBytes, which is a
		// header and then some -- what anybody opening a binary in a panel is
		// looking for -- and an answer of 200, not 415: the browser logs every
		// 4xx as a failed request, and this one was not a failure.
		//
		// Still an attachment of octet-stream, so nothing here is anything a
		// browser renders; the viewer reads the bytes and draws text.
		hex := buf
		if len(hex) > previewHexBytes {
			hex = hex[:previewHexBytes]
		}
		setAttachmentHeaders(w, name)
		w.Header().Set("X-Preview-Kind", string(browse.KindBinary))
		if info.Size() > int64(len(hex)) {
			w.Header().Set("X-Preview-Truncated", "true")
		}
		_, _ = w.Write(hex)
		return
	}
	setAttachmentHeaders(w, name)
	w.Header().Set("X-Preview-Kind", string(browse.KindText))
	if encoding != "" {
		w.Header().Set("X-Preview-Encoding", encoding)
	}
	// Still text, still an attachment, still nothing a browser will render --
	// this header only says that a *second* endpoint would draw this file, so
	// the panel can offer the choice. The bytes in this response are unchanged
	// by it, which is why it can be added to the safe endpoint at all.
	if markup, _ := browse.SniffMarkup(name, head); markup != browse.MarkupNone {
		w.Header().Set("X-Preview-Markup", string(markup))
	}
	// The validator the editor sends back in If-Match (handleWriteFile), and
	// only for a file sent whole and as it is on disk. An edit of a cut-short
	// view would save the cut; a decoded file was sent as UTF-8 its bytes on
	// disk are not, so the hash of what was sent could never match, and the
	// save refuses it anyway rather than change its encoding.
	if !truncated && encoding == "" {
		w.Header().Set("ETag", contentETag(text))
	}
	if truncated {
		// The panel says so on screen. A preview that silently stops is the
		// same defect as a directory listing that silently stops, which this
		// panel already refuses to do.
		w.Header().Set("X-Preview-Truncated", "true")
	}
	_, _ = w.Write(text)
}

// handleUpload writes files into a directory inside a project.
//
// The response carries the absolute paths back, because the one thing the user
// wants immediately afterwards is to name the file at a prompt.
func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	p, err := s.DB.GetProject(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	// `?dest=panel` writes outside the project.
	//
	// A screenshot pasted into a terminal used to land in the session's working
	// directory, which for an agent session is a git repository -- so pasting a
	// picture at somebody dirtied their tree, and the file was still there
	// afterwards. 「粘贴图片不要直接粘贴到项目根目录啊」. The panel keeps its
	// own directory for these; the project stays the *other* option, because
	// dragging a file into the tree still means "put it here".
	dir := ""
	if r.URL.Query().Get("dest") == "panel" {
		dir, err = s.ensureRoot(r.Context(), "pasted", 0o700)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
	} else {
		dir, err = browse.Resolve(p.Path, r.URL.Query().Get("path"))
		if err != nil {
			writeBrowseErr(w, err)
			return
		}
	}
	if info, serr := os.Stat(dir); serr != nil || !info.IsDir() {
		writeErr(w, http.StatusBadRequest, "upload target is not a directory")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	reader, err := r.MultipartReader()
	if err != nil {
		writeErr(w, http.StatusBadRequest, "expected a multipart upload")
		return
	}
	// Streamed part by part rather than ParseMultipartForm, which buffers the
	// whole request in memory and on disk before the handler sees any of it.
	var written []string
	for {
		part, perr := reader.NextPart()
		if errors.Is(perr, io.EOF) {
			break
		}
		if perr != nil {
			writeErr(w, http.StatusBadRequest, "malformed upload: "+perr.Error())
			return
		}
		if part.FormName() != "file" || part.FileName() == "" {
			part.Close()
			continue
		}
		// The browser sends whatever the file was called, which on some
		// platforms includes a path. Only the last element is ours to use, and
		// it still goes through Resolve so that a crafted "..%2f" cannot land
		// outside the directory that was validated above.
		base := filepath.Base(filepath.FromSlash(part.FileName()))
		if base == "." || base == ".." || strings.ContainsRune(base, filepath.Separator) {
			part.Close()
			writeErr(w, http.StatusBadRequest, "unusable filename")
			return
		}
		// Joined rather than passed through browse.Resolve, which resolves
		// symlinks and so requires the path to exist — which an upload target
		// by definition does not. Containment still holds: dir came back from
		// Resolve, and filepath.Base cannot produce a separator, so the result
		// is one element inside an already-validated directory. A symlink
		// sitting at that name does not help an attacker either, because
		// O_EXCL refuses to open anything that already exists.
		f, target, oerr := createUnique(dir, base)
		if oerr != nil {
			part.Close()
			writeErr(w, http.StatusInternalServerError, oerr.Error())
			return
		}
		_, cerr := io.Copy(f, part)
		part.Close()
		if closeErr := f.Close(); cerr == nil {
			cerr = closeErr
		}
		if cerr != nil {
			// A partial file is worse than no file: the agent would read it.
			_ = os.Remove(target)
			writeErr(w, http.StatusInternalServerError, "writing "+base+": "+cerr.Error())
			return
		}
		written = append(written, target)
	}
	if len(written) == 0 {
		writeErr(w, http.StatusBadRequest, "no files in the upload")
		return
	}
	// emptyIfNil: `written` is nil when no part of the multipart body was
	// named "file", so the response was `{"paths": null}` and the frontend
	// would map over it. Nothing sends such a request today, which is the only
	// reason this has not been seen.
	writeJSON(w, http.StatusOK, map[string]any{"paths": emptyIfNil(written)})
}

// createUnique opens a new file in dir, adding -1, -2, ... until the name is
// free.
//
// O_EXCL every time, which is the part that must not be lost: an upload may
// never quietly replace a file an agent is working on, and the check-then-open
// version of this has a window between the two where it can. Each attempt is
// atomic; a collision is a retry rather than a race.
//
// Refusing was the old answer -- 409 `screenshot.png already exists` -- and it
// is the wrong one for what this is actually for. Pasting a screenshot at an
// agent produces `image.png` every single time, from every operating system,
// so the second paste of a session always failed and the fix offered to the
// person was to go and rename a file they never chose the name of.
//
// The suffix goes before the extension, because `image-1.png` is a picture and
// `image.png-1` is not. A name with no extension gets the suffix at the end.
func createUnique(dir, base string) (*os.File, string, error) {
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for i := 0; ; i++ {
		name := base
		if i > 0 {
			name = fmt.Sprintf("%s-%d%s", stem, i, ext)
		}
		target := filepath.Join(dir, name)
		f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			return f, target, nil
		}
		if !os.IsExist(err) {
			return nil, "", err
		}
		// A bound, because this loop is driven by what is on disk and the disk
		// is not this package's to trust. A directory holding a thousand
		// `image-N.png` is somebody's mistake, not a reason to sit in a loop
		// stat-ing forever.
		if i >= 999 {
			return nil, "", fmt.Errorf("%s: too many files with this name already", base)
		}
	}
}

// asciiFilename is the legacy half of Content-Disposition: printable ASCII
// only, with anything else replaced rather than dropped.
//
// Replaced so that a name which is entirely non-ASCII does not collapse to
// nothing — a browser old enough to need this parameter still has to be given
// something to call the file. Byte-wise, so one CJK character becomes three
// underscores; that only ever reaches clients that cannot read filename*.
func asciiFilename(name string) string {
	out := make([]byte, 0, len(name))
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c < 0x20 || c >= 0x7f || c == '"' || c == '\\' {
			out = append(out, '_')
			continue
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		return "download"
	}
	return string(out)
}

// rfc5987 percent-encodes a filename for the `filename*` parameter.
//
// Everything outside the specification's attr-char set is escaped, on the
// UTF-8 bytes, which is what the encoding is defined over.
func rfc5987(name string) string {
	const attrChars = "!#$&+-.^_`|~"
	var b strings.Builder
	for i := 0; i < len(name); i++ {
		c := name[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9',
			strings.IndexByte(attrChars, c) >= 0:
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func writeBrowseErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, browse.ErrOutsideRoot):
		writeErr(w, http.StatusForbidden, "outside the project")
	case errors.Is(err, os.ErrNotExist):
		writeErr(w, http.StatusNotFound, "no such path")
	default:
		writeErr(w, http.StatusBadRequest, err.Error())
	}
}

func (s *Server) handleGetNote(w http.ResponseWriter, r *http.Request) {
	pid := chi.URLParam(r, "id")
	if _, err := s.DB.GetProject(r.Context(), pid); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	note, err := s.DB.GetNote(r.Context(), pid)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, note)
}

type putNoteRequest struct {
	Content string `json:"content"`
	// BaseRev is the revision the client's text was built on. Present means
	// "only write if nothing has changed under me". Absent is an unconditional
	// write, which is what the CLI and the tests want and what a client that
	// cannot merge should not be sending.
	BaseRev *int64 `json:"baseRev"`
}

// maxNoteBytes bounds a note. Generous for prose, small enough that the whole
// thing can be sent on every save without thinking about it.
const maxNoteBytes = 256 << 10

// handleGetGlobalNote is handleGetNote without a project to look up.
func (s *Server) handleGetGlobalNote(w http.ResponseWriter, r *http.Request) {
	note, err := s.DB.GetGlobalNote(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, note)
}

// handlePutGlobalNote is handlePutNote for it, including the same conflict
// answer: the editor is the same component and cannot have two shapes of 409.
func (s *Server) handlePutGlobalNote(w http.ResponseWriter, r *http.Request) {
	var req putNoteRequest
	if !decode(w, r, &req) {
		return
	}
	if len(req.Content) > maxNoteBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "note is too long")
		return
	}
	var note store.Note
	var err error
	if req.BaseRev != nil {
		note, err = s.DB.SetGlobalNoteIfUnchanged(r.Context(), req.Content, *req.BaseRev)
		if errors.Is(err, store.ErrNoteStale) {
			current, gerr := s.DB.GetGlobalNote(r.Context())
			if gerr != nil {
				writeErr(w, http.StatusInternalServerError, gerr.Error())
				return
			}
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":   "the note changed elsewhere",
				"current": current,
			})
			return
		}
	} else {
		note, err = s.DB.SetGlobalNote(r.Context(), req.Content)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Every project's panel socket, because this note is reachable from all of
	// them and a second tab showing a stale copy is the thing the revision
	// check exists to make visible rather than silent.
	s.notifyPanel(store.GlobalNoteID, "note")
	writeJSON(w, http.StatusOK, note)
}

func (s *Server) handlePutNote(w http.ResponseWriter, r *http.Request) {
	pid := chi.URLParam(r, "id")
	var req putNoteRequest
	if !decode(w, r, &req) {
		return
	}
	if len(req.Content) > maxNoteBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "note is too long")
		return
	}
	if _, err := s.DB.GetProject(r.Context(), pid); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	var note store.Note
	var err error
	if req.BaseRev != nil {
		note, err = s.DB.SetNoteIfUnchanged(r.Context(), pid, req.Content, *req.BaseRev)
		if errors.Is(err, store.ErrNoteStale) {
			// The current note goes back with the rejection so the client can
			// show both versions without a second round trip.
			current, gerr := s.DB.GetNote(r.Context(), pid)
			if gerr != nil {
				writeErr(w, http.StatusInternalServerError, gerr.Error())
				return
			}
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":   "the note changed elsewhere",
				"current": current,
			})
			return
		}
	} else {
		note, err = s.DB.SetNote(r.Context(), pid, req.Content)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyPanel(pid, "note")
	writeJSON(w, http.StatusOK, note)
}

func (s *Server) handleListTodos(w http.ResponseWriter, r *http.Request) {
	pid := chi.URLParam(r, "id")
	if _, err := s.DB.GetProject(r.Context(), pid); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	todos, err := s.DB.ListTodos(r.Context(), pid)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, emptyIfNil(todos))
}

type createTodoRequest struct {
	Text string `json:"text"`
}

// maxTodoBytes bounds one item. A todo is a line, not a document.
const maxTodoBytes = 2000

func (s *Server) handleCreateTodo(w http.ResponseWriter, r *http.Request) {
	pid := chi.URLParam(r, "id")
	var req createTodoRequest
	if !decode(w, r, &req) {
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		writeErr(w, http.StatusBadRequest, "text is required")
		return
	}
	if len(text) > maxTodoBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "item is too long")
		return
	}
	if _, err := s.DB.GetProject(r.Context(), pid); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	todo, err := s.DB.CreateTodo(r.Context(), id.New(), pid, text)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyPanel(pid, "todos")
	writeJSON(w, http.StatusCreated, todo)
}

type patchTodoRequest struct {
	Text *string `json:"text"`
	Done *bool   `json:"done"`
}

func (s *Server) handlePatchTodo(w http.ResponseWriter, r *http.Request) {
	tid := chi.URLParam(r, "todoID")
	var req patchTodoRequest
	if !decode(w, r, &req) {
		return
	}
	ctx := r.Context()
	if req.Text != nil {
		text := strings.TrimSpace(*req.Text)
		if text == "" {
			writeErr(w, http.StatusBadRequest, "text must not be empty; delete the item instead")
			return
		}
		if len(text) > maxTodoBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, "item is too long")
			return
		}
		if err := s.DB.SetTodoText(ctx, tid, text); err != nil {
			s.writeStoreErr(w, err)
			return
		}
	}
	if req.Done != nil {
		if err := s.DB.SetTodoDone(ctx, tid, *req.Done); err != nil {
			s.writeStoreErr(w, err)
			return
		}
	}
	todo, err := s.DB.GetTodo(ctx, tid)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.notifyPanel(todo.ProjectID, "todos")
	writeJSON(w, http.StatusOK, todo)
}

func (s *Server) handleDeleteTodo(w http.ResponseWriter, r *http.Request) {
	tid := chi.URLParam(r, "todoID")
	// Read it first: after the delete there is nothing left to say which
	// project's list changed, and a broadcast without that makes every viewer
	// refetch every panel.
	todo, err := s.DB.GetTodo(r.Context(), tid)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if err := s.DB.DeleteTodo(r.Context(), tid); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.notifyPanel(todo.ProjectID, "todos")
	w.WriteHeader(http.StatusNoContent)
}

// browseRoot is how far the directory picker may climb; browseHome is where it
// starts. They used to be one thing, the home directory, and the two ideas are
// not the same.
//
// Rooting the containment at home also made home the only place that existed.
// A panel running as root saw /root and nothing else, so a repository on
// /srv, /opt or a mounted volume -- which is where repositories on a server
// usually are -- could not be reached by the control whose entire job is
// reaching one. The stated way out was the text field beside the picker, and
// it is a poor one: it wants a path you already know by heart, which is
// exactly what somebody opening a directory picker does not have.
//
// So the root is the filesystem and home is only the first screen. The old
// comment's argument -- that a picker rooted at the filesystem opens on /boot
// and /proc -- was about that first screen, and it still holds: nobody lands
// there, they land where they live and climb out if they need to.
//
// Neither is a security boundary and neither was ever offered as one. This
// endpoint is behind the same session as a writable terminal, and anyone
// through that door can read the disk anyway.
func browseRoot() string { return string(filepath.Separator) }

func browseHome() string {
	home, err := os.UserHomeDir()
	if err != nil {
		// Home now decides the first screen and what a typed `~` means, and
		// nothing else. A machine that cannot say where home is is a reason to
		// open at "/", not a reason for the picker to answer 500 and be
		// unusable -- which is what it did while home was also the root.
		return browseRoot()
	}
	return home
}

func (s *Server) handleBrowse(w http.ResponseWriter, r *http.Request) {
	root, home := browseRoot(), browseHome()
	// An absent `path` means "wherever this user lives", which is a different
	// request from an empty one: with the root at "/", an empty path is the
	// filesystem root, and that is where the first crumb goes. Has() is what
	// tells them apart -- Get() answers "" to both.
	q := r.URL.Query()
	path := q.Get("path")
	if !q.Has("path") {
		path = home
	}
	listing, err := browse.Dirs(root, path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"root":      root,
		"home":      home,
		"path":      listing.Path,
		"parent":    listing.Parent,
		"entries":   emptyIfNil(listing.Entries),
		"total":     listing.Total,
		"truncated": listing.Truncated,
	})
}

type mkdirRequest struct {
	Path string `json:"path"`
	Name string `json:"name"`
}

// handleClipboard puts text in the tmux paste buffer.
//
// One buffer for the socket, which is what tmux has: this is the panel filling
// the clipboard so whatever is in a pane can take it -- prefix-] in tmux, or an
// agent that reads the buffer -- rather than the panel typing for you. Typing
// is `Paste`, and it is a different thing that already exists.
//
// Bounded, because it goes on a command's standard input and the buffer is
// shared with everything else on the socket. A path is a few hundred bytes.
func (s *Server) handleClipboard(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text string `json:"text"`
	}
	if !decode(w, r, &req) {
		return
	}
	if len(req.Text) > 64*1024 {
		writeErr(w, http.StatusRequestEntityTooLarge, "too much for a paste buffer")
		return
	}
	if err := s.Tmux.LoadBuffer(r.Context(), req.Text); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleProjectMkdir makes a directory inside a project.
//
// The directory picker has been able to do this since it existed, against the
// home directory; the file tree could not, against the project it is showing.
// Same helper, same refusals -- `browse.Mkdir` is where the name is checked and
// the root is enforced -- so the only new thing here is which root.
func (s *Server) handleProjectMkdir(w http.ResponseWriter, r *http.Request) {
	var req mkdirRequest
	if !decode(w, r, &req) {
		return
	}
	p, err := s.DB.GetProject(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	created, err := browse.Mkdir(p.Path, req.Path, strings.TrimSpace(req.Name))
	if err != nil {
		if os.IsExist(err) {
			writeErr(w, http.StatusConflict, req.Name+" already exists")
			return
		}
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"path": created})
}

func (s *Server) handleBrowseMkdir(w http.ResponseWriter, r *http.Request) {
	var req mkdirRequest
	if !decode(w, r, &req) {
		return
	}
	root := browseRoot()
	created, err := browse.Mkdir(root, req.Path, strings.TrimSpace(req.Name))
	if err != nil {
		// The two that a person can act on, told apart. "already exists" is a
		// different instruction from "that is not a name".
		if os.IsExist(err) {
			writeErr(w, http.StatusConflict, req.Name+" already exists")
			return
		}
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"path": created, "abs": filepath.Join(root, created)})
}
