"use client";

import { Eye, EyeOff } from "lucide-react";
import {
  forwardRef,
  useId,
  useState,
  type ComponentPropsWithoutRef,
} from "react";

import { TextField } from "@/components/common/text-field";
import { useTranslations } from "@/hooks/use-i18n";

type PasswordFieldProps = Omit<
  ComponentPropsWithoutRef<typeof TextField>,
  "endAdornment" | "type"
>;

/** Each field owns its visibility so checking one value never reveals its confirmation. */
export const PasswordField = forwardRef<HTMLInputElement, PasswordFieldProps>(
  function PasswordField({ id, label, ...props }, ref) {
    const t = useTranslations("auth");
    const generatedId = useId();
    const inputId = id ?? generatedId;
    const [visible, setVisible] = useState(false);
    const Icon = visible ? EyeOff : Eye;

    return (
      <TextField
        {...props}
        autoCapitalize="none"
        autoCorrect="off"
        endAdornment={
          <button
            aria-controls={inputId}
            aria-describedby={`${inputId}-label`}
            aria-label={
              visible ? t("passwordToggle.hide") : t("passwordToggle.show")
            }
            aria-pressed={visible}
            className="-me-1 inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-canvas hover:text-ink focus-visible:outline-2 focus-visible:outline-primary"
            disabled={props.disabled}
            onClick={() => setVisible((value) => !value)}
            type="button"
          >
            <Icon aria-hidden="true" className="size-5" />
          </button>
        }
        id={inputId}
        label={label}
        ref={ref}
        spellCheck={false}
        type={visible ? "text" : "password"}
      />
    );
  },
);
