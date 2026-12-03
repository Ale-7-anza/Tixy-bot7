import { Bricolage_Grotesque } from "next/font/google";
import "./panel.css";

const font = Bricolage_Grotesque({ subsets: ["latin"], display: "swap", variable: "--font" });

export const metadata = {
  title: "Panel · TixPays",
  robots: { index: false, follow: false },
};

export const viewport = { width: "device-width", initialScale: 1, themeColor: "#030c49" };

export default function PanelLayout({ children }) {
  return <div className={`panel-root ${font.variable}`}>{children}</div>;
}
