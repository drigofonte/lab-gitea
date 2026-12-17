import type { ReactNode } from "react";

export const metadata = { title: process.env.APP_DISPLAY_NAME ?? "App" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: "4rem auto", maxWidth: 560 }}>
        {children}
      </body>
    </html>
  );
}
