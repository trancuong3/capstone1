"use client";

import Link from "next/link";

import { ProfileAvatar } from "@/components/common/profile-avatar";
import { useTranslations } from "@/hooks/use-i18n";
import type { ChildProfileDTO } from "@/types/child";

export function SelectedChildIdentity({ child }: { child: ChildProfileDTO }) {
  const tParent = useTranslations("parent");

  // Hiện bé của thao tác đang diễn ra. Đường dẫn đổi bé đưa phụ huynh về phần chọn hồ sơ trên
  // bảng điều khiển.
  return (
    <div className="flex w-full items-center gap-3 rounded-card border border-border bg-white p-3 sm:w-fit sm:min-w-[320px]">
      <ProfileAvatar
        ariaLabel={tParent("children.avatarAria", { alias: child.alias })}
        displayName={child.alias}
        imageUrl={child.avatar_url}
      />
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold text-ink">{child.alias}</p>
        <p className="text-sm text-muted">
          {tParent("children.gradeLabel", { grade: child.grade })}
        </p>
      </div>
      <Link
        className="inline-flex min-h-11 shrink-0 items-center rounded-control px-3 py-2 text-sm font-semibold text-primary underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary"
        href="/dashboard?focus=child-selection"
      >
        {tParent("children.switchProfile")}
      </Link>
    </div>
  );
}
