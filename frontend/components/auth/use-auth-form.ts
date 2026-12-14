"use client";

import { useEffect, useRef, type FormEvent } from "react";
import type {
  FieldErrors,
  FieldPath,
  FieldValues,
  UseFormTrigger,
} from "react-hook-form";

import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useHydrated } from "@/hooks/use-hydrated";

/** Parent forms wait for their session provider before accepting a submission. */
export function useAuthFormSubmit(
  submit: (event: FormEvent<HTMLFormElement>) => Promise<void>,
  isSubmitting: boolean,
) {
  const { status } = useAuthRuntime();
  return useSingleSubmit(submit, status === "initializing" || isSubmitting);
}

/** Lock before async validation. A second submit can arrive before React disables the button. */
export function useSingleSubmit(
  submit: (event: FormEvent<HTMLFormElement>) => Promise<void>,
  isBusy: boolean,
) {
  const isHydrated = useHydrated();
  const pending = useRef(false);
  const disabled = !isHydrated || isBusy;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || pending.current) return;
    pending.current = true;
    try {
      await submit(event);
    } finally {
      pending.current = false;
    }
  }

  return { disabled, onSubmit };
}

/** Re-translate visible validation errors without reporting untouched fields. */
export function useLocalizedAuthErrors<Values extends FieldValues>(
  locale: string,
  errors: FieldErrors<Values>,
  trigger: UseFormTrigger<Values>,
) {
  const previousLocale = useRef(locale);
  useEffect(() => {
    if (previousLocale.current === locale) return;
    previousLocale.current = locale;
    const fields = Object.keys(errors) as FieldPath<Values>[];
    if (fields.length) void trigger(fields);
  }, [errors, locale, trigger]);
}
