/** @type {import('next').NextConfig} */
const fonts = ["./assets/fonts/**"];

const nextConfig = {
  poweredByHeader: false,
  // resvg y sharp usan binarios nativos: se cargan desde node_modules, sin empaquetar.
  serverExternalPackages: ["@resvg/resvg-js", "sharp"],
  // Las tipografías de las piezas tienen que viajar con las funciones que las arman.
  outputFileTracingIncludes: {
    "/api/panel/[...path]": fonts,
    "/api/telegram": fonts,
  },
};

export default nextConfig;
