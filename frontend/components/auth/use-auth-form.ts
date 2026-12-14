"use client";

import type { FormEvent } from "react";

import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useSingleSubmit } from "@/hooks/use-form-helpers";

export {
  useLocalizedFormErrors as useLocalizedAuthErrors,
  useSingleSubmit,
} from "@/hooks/use-form-helpers";

/** Parent forms wait for their session provider before accepting a submission. */
export function useAuthFormSubmit(
  submit: (event: FormEvent<HTMLFormElement>) => Promise<void>,
  isSubmitting: boolean,
) {
  const { status } = useAuthRuntime();
  return useSingleSubmit(submit, status === "initializing" || isSubmitting);
}
