import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const projectRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(projectRoot, "index.html"),
        marketplace: resolve(projectRoot, "frontend/index.html"),
        entrada: resolve(projectRoot, "frontend/entrada.html"),
        terminos: resolve(projectRoot, "frontend/terminos.html"),
      },
    },
  },
});
