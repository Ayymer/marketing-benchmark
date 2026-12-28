import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Marketing Benchmark — Competitor Intelligence Workspace",
  description:
    "Track competitor positioning, messaging changes, offers, mobile apps, ad libraries, and company profiles in one clean marketing workspace.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-background text-foreground antialiased">
        {children}
      </body>
    </html>
  );
}
