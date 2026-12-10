import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// The guest page (docs/collab.md), as a build of its own after the panel's.
//
// Not a second input of the panel's build: with two entries rollup splits
// what they share -- React, the dictionary, xterm -- into common chunks, and
// the panel's first paint became three files under new names, which is a
// change to the panel made by a page the panel's owner never loads. Built
// apart, the guest page carries its own copy of those (about 300 KB over the
// wire) and the panel's bundle is byte for byte what it was.
//
// Into the same directory, after the panel's build has emptied it; the two
// share only content-hashed names under assets/, so neither overwrites the
// other.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../internal/webui/dist',
    emptyOutDir: false,
    rollupOptions: {
      input: { collab: 'collab.html' },
    },
  },
})
