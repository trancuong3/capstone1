import { Button } from "@/components/common/button";
import { useI18n } from "@/hooks/use-i18n";
import type { OAuthProvider } from "@/lib/api/auth-service";

interface OAuthProviderButtonsProps {
  disabled: boolean;
  socialLoading: OAuthProvider | null;
  onProvider: (provider: OAuthProvider) => Promise<void>;
}

function GoogleMark() {
  return (
    <svg aria-hidden="true" className="size-5 shrink-0" viewBox="0 0 48 48">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.91c-.58 2.96-2.26 5.48-4.74 7.18l7.73 6C44.4 37.96 46.98 31.9 46.98 24.55Z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59A14.45 14.45 0 0 1 9.75 24c0-1.59.27-3.13.76-4.59l-7.98-6.19A23.9 23.9 0 0 0 0 24c0 3.87.93 7.52 2.56 10.78l7.97-6.19Z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.9-5.8l-7.73-6c-2.14 1.44-4.89 2.3-8.17 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z"
      />
    </svg>
  );
}

function FacebookMark() {
  return (
    <svg aria-hidden="true" className="size-5 shrink-0" viewBox="0 0 24 24">
      <path
        fill="#1877F2"
        d="M24 12a12 12 0 1 0-13.875 11.85v-8.38H7.08V12h3.045V9.35c0-3 1.79-4.66 4.52-4.66 1.31 0 2.68.235 2.68.235v2.95h-1.51c-1.49 0-1.955.925-1.955 1.875V12h3.33l-.532 3.47H13.86v8.38A12 12 0 0 0 24 12Z"
      />
    </svg>
  );
}

/** Shared provider controls keep registration and login visually and behaviorally aligned. */
export function OAuthProviderButtons({
  disabled,
  socialLoading,
  onProvider,
}: OAuthProviderButtonsProps) {
  const { t } = useI18n();
  return (
    <div className="account-providers grid gap-3">
      <div className="relative py-2">
        <div className="absolute inset-0 flex items-center" aria-hidden="true">
          <span className="w-full border-t border-border" />
        </div>
        <div className="relative flex justify-center">
          <span className="bg-canvas px-3 text-sm font-semibold text-muted sm:bg-white">
            {t("auth.login.orContinueWith")}
          </span>
        </div>
      </div>
      <Button
        className="border border-border"
        disabled={disabled}
        isLoading={socialLoading === "google"}
        onClick={() => void onProvider("google")}
        type="button"
        variant="quiet"
      >
        {socialLoading !== "google" ? <GoogleMark /> : null}
        {t("auth.login.continueWithGoogle")}
      </Button>
      <Button
        className="border border-border"
        disabled={disabled}
        isLoading={socialLoading === "facebook"}
        onClick={() => void onProvider("facebook")}
        type="button"
        variant="quiet"
      >
        {socialLoading !== "facebook" ? <FacebookMark /> : null}
        {t("auth.login.continueWithFacebook")}
      </Button>
    </div>
  );
}
