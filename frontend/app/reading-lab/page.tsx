import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ReadingLab } from "@/components/reading-lab/reading-lab";

export const metadata: Metadata = {
  title: "Góc thử nghiệm đọc",
  robots: { index: false, follow: false },
};

export default function ReadingLabPage() {
  // The demonstration uses a fictional story. No session, child or book identifiers.
  if (process.env.NODE_ENV !== "development") notFound();
  return <ReadingLab />;
}
