"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import {
  setApiReadCacheActorScope,
  setApiReadCacheEnabled,
} from "@/lib/api/read-cache";

import type { BookService } from "@/lib/api/book-service";
import type { BookContentReportService } from "@/lib/api/book-content-report-service";
import type { ChildService } from "@/lib/api/child-service";
import type { ComprehensionService } from "@/lib/api/comprehension-service";
import { createComprehensionService } from "@/lib/api/tutor-question-service";
import type { DevicePermissionService } from "@/lib/api/device-permission-service";
import type { DifficultWordService } from "@/lib/api/difficult-word-service";
import type { PageMatchService } from "@/lib/api/page-match-service";
import {
  createParentPrivateBookService,
  type ParentPrivateBookService,
} from "@/lib/api/parent-private-book-service";
import type { PictureDescriptionService } from "@/lib/api/picture-description-service";
import type { ProfileService } from "@/lib/api/profile-service";
import type { ReportService } from "@/lib/api/report-service";
import type { ReadingService } from "@/lib/api/reading-service";
import type { ReadingManagementService } from "@/lib/api/reading-management-service";
import type { ReadingSocketAdapter } from "@/lib/api/reading-socket-adapter";
import type { ReadingPresenceService } from "@/lib/api/reading-presence-service";
import type { SessionService } from "@/lib/api/session-service";
import type { SentenceShooterService } from "@/lib/api/sentence-shooter-service";
import type { TutorService } from "@/lib/api/tutor-service";

import { createChildService } from "@/lib/api/child-service";
import { createBookService } from "@/lib/api/book-service";
import { createBookContentReportService } from "@/lib/api/book-content-report-service";
import { createSessionService } from "@/lib/api/session-service";
import { createSentenceShooterService } from "@/lib/api/sentence-shooter-service";
import { createPictureDescriptionService } from "@/lib/api/picture-description-service";
import { createReportService } from "@/lib/api/report-service";
import { createDifficultWordService } from "@/lib/api/difficult-word-service";
import { createProfileService } from "@/lib/api/profile-service";
import { createReadingService } from "@/lib/api/reading-service";
import { createReadingManagementService } from "@/lib/api/reading-management-service";
import { createPageMatchService } from "@/lib/api/page-match-service";
import { createDevicePermissionService } from "@/lib/api/device-permission-service";
import { createReadingSocketAdapter } from "@/lib/api/reading-socket-adapter";
import { createReadingPresenceService } from "@/lib/api/reading-presence-service";
import { createTutorService } from "@/lib/api/tutor-service";
import {
  createChildProgressService,
  type ChildProgressService,
} from "@/lib/api/child-progress-service";

import type { AppMockScenario } from "@/types/ui-state";
import type { Group5DemoState } from "@/types/reports";

export interface AppServices {
  bookService: BookService;
  bookContentReportService: BookContentReportService;
  /** AI progress assessment; absent in tests and demos. */
  childProgressService?: ChildProgressService;
  childService: ChildService;
  comprehensionService: ComprehensionService;
  devicePermissionService: DevicePermissionService;
  difficultWordService: DifficultWordService;
  pageMatchService: PageMatchService;
  parentPrivateBookService?: ParentPrivateBookService;
  profileService: ProfileService;
  reportService: ReportService;
  readingService: ReadingService;
  readingManagementService: ReadingManagementService;
  /** Opt-in "nobody in frame" parent email; absent in tests and demos. */
  readingPresenceService?: ReadingPresenceService;
  readingSocketAdapter: ReadingSocketAdapter;
  sessionService: SessionService;
  sentenceShooterService?: SentenceShooterService;
  pictureDescriptionService?: PictureDescriptionService;
  tutorService: TutorService;
}

export const AppServicesContext = createContext<AppServices | null>(null);

interface AppServicesProviderProps {
  children: ReactNode;
  bookScenario?: AppMockScenario;
  difficultWordScenario?: Group5DemoState;
  reportScenario?: Group5DemoState;
  scenario?: AppMockScenario;
  sessionScenario?: Group5DemoState;
}

function createUnavailableService<T>(serviceName: string): T {
  return new Proxy(
    {},
    {
      get() {
        return () => {
          throw new Error(`${serviceName} is not implemented yet.`);
        };
      },
    },
  ) as T;
}

export function AppServicesProvider({
  children,
  scenario,
}: AppServicesProviderProps) {
  const parentServices = useContext(AppServicesContext);
  const authRuntime = useContext(AuthRuntimeContext);

  // Đặt phạm vi bộ nhớ đệm theo người đang đăng nhập trước khi các màn hình con yêu cầu
  // lịch sử hoặc tiến bộ. Khi chuyển tài khoản phải bỏ các kết quả cũ.
  useLayoutEffect(() => {
    if (typeof window !== "undefined" && process.env.NODE_ENV !== "test") {
      setApiReadCacheEnabled(true);
    }
    setApiReadCacheActorScope(authRuntime?.session?.user?.id ?? null);
  }, [authRuntime?.session?.user?.id]);

  const isTest =
    typeof process !== "undefined" &&
    process.env.NODE_ENV === "test" &&
    scenario !== "default";
  const isReadingEnabled = !isTest;

  // Các màn hình đọc và báo cáo dùng chung dịch vụ trong provider. ID bé được chọn riêng
  // trong AppStore và truyền vào từng thao tác.
  const services = useMemo<AppServices>(
    () => ({
      childService: createChildService(),
      childProgressService: isReadingEnabled
        ? createChildProgressService()
        : undefined,
      profileService: createProfileService(),
      bookService: createBookService(),
      bookContentReportService: createBookContentReportService(),
      parentPrivateBookService: createParentPrivateBookService(),
      difficultWordService: createDifficultWordService(),
      reportService: createReportService(),
      sessionService: createSessionService(),
      sentenceShooterService: createSentenceShooterService(),
      pictureDescriptionService: createPictureDescriptionService(),

      comprehensionService: isReadingEnabled
        ? createComprehensionService()
        : createUnavailableService<ComprehensionService>(
            "ComprehensionService",
          ),

      readingService: isReadingEnabled
        ? createReadingService()
        : createUnavailableService<ReadingService>("ReadingService"),

      readingManagementService: createReadingManagementService(),
      readingPresenceService: isReadingEnabled
        ? createReadingPresenceService()
        : undefined,

      pageMatchService: isReadingEnabled
        ? createPageMatchService()
        : createUnavailableService<PageMatchService>("PageMatchService"),

      devicePermissionService: isReadingEnabled
        ? createDevicePermissionService()
        : createUnavailableService<DevicePermissionService>(
            "DevicePermissionService",
          ),

      readingSocketAdapter: isReadingEnabled
        ? createReadingSocketAdapter()
        : createUnavailableService<ReadingSocketAdapter>(
            "ReadingSocketAdapter",
          ),

      tutorService: isReadingEnabled
        ? createTutorService()
        : createUnavailableService<TutorService>("TutorService"),
    }),
    [isReadingEnabled],
  );

  if (parentServices && scenario === undefined) {
    return <>{children}</>;
  }

  return (
    <AppServicesContext.Provider value={services}>
      {children}
    </AppServicesContext.Provider>
  );
}
