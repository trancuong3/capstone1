"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import {
  createAdminKaraokeService,
  type AdminKaraokeService,
} from "@/lib/api/admin-karaoke-service";
import {
  createKaraokeService,
  type KaraokeService,
} from "@/lib/api/karaoke-service";

const Context = createContext<AdminKaraokeService | null>(null);
/** Tạo adapter quản trị karaoke ổn định trong suốt vòng đời layout; cho phép truyền service riêng khi kiểm thử. */
export function KaraokeServicesProvider({
  children,
  service,
}: {
  children: ReactNode;
  service?: AdminKaraokeService;
}) {
  const [value] = useState(() => service ?? createAdminKaraokeService());
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
/** Lấy service admin từ context, báo lỗi cấu hình nếu chưa được bọc provider. */
export function useAdminKaraoke() {
  const value = useContext(Context);
  if (!value) throw new Error("KaraokeServicesProvider is required");
  return value;
}

// Hai layout dùng hai context khác nhau. Phần phát cho
// bé chỉ nhận dịch vụ đọc danh mục và lấy bài hát.
const ParentContext = createContext<KaraokeService | null>(null);
/** Cấp adapter thư viện/phát nhạc cho cây giao diện bé, tách context với các thao tác quản trị. */
export function ParentKaraokeServicesProvider({
  children,
  service,
}: {
  children: ReactNode;
  service?: KaraokeService;
}) {
  const [value] = useState(() => service ?? createKaraokeService());
  return (
    <ParentContext.Provider value={value}>{children}</ParentContext.Provider>
  );
}
/** Lấy adapter karaoke của phụ huynh từ provider hiện tại. */
export function useKaraokeService() {
  const value = useContext(ParentContext);
  if (!value) throw new Error("ParentKaraokeServicesProvider is required");
  return value;
}
