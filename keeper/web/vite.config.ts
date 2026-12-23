import { defineConfig } from "vite";

// Relative links, so the page also works from a folder such as a GitHub Pages site.
export default defineConfig({ base: "./", build: { outDir: "../dist", emptyOutDir: true, target: "es2022" } });
