/** @type {import('next').NextConfig} */
const fonts = ["./assets/fonts/**"];

const nextConfig = {
  poweredByHeader: false,
  // resvg usa un binario nativo: se carga desde node_modules, sin empaquetar.
  serverExternalPackages: ["@resvg/resvg-js"],
  // Las tipografías de las piezas tienen que viajar con las funciones que las dibujan.
  outputFileTracingIncludes: {
    "/api/panel/[...path]": fonts,
    "/api/telegram": fonts,
  },
};

export default nextConfig;
