import type { Metadata } from "next";
import { Chakra_Petch, IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";
import { CurrencyProvider } from "@/components/currency";

const chakra = Chakra_Petch({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-chakra" });
const plex = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex" });
const plexMono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-plex-mono" });

export const metadata: Metadata = {
  title: "Partsmith: parts lists that wire up",
  description: "Describe an electronics project. Get a parts list that's checked for voltage, current, logic levels and I²C clashes.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${chakra.variable} ${plex.variable} ${plexMono.variable}`}>
      <body className="min-h-dvh"><CurrencyProvider>{children}</CurrencyProvider></body>
    </html>
  );
}
