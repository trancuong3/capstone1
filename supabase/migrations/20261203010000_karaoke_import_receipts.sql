-- Server-owned recovery state for a one-file upload. Published songs keep their original schema.
-- Biên nhận theo admin và khóa yêu cầu giúp tiếp tục upload/nhận diện sau gián đoạn mà không tạo trùng bài.
CREATE TABLE IF NOT EXISTS public.karaoke_import_receipts (
    song_id uuid PRIMARY KEY REFERENCES public.karaoke_songs(id) ON DELETE CASCADE,
    draft_version_id uuid NOT NULL,
    base_revision integer NOT NULL CHECK (base_revision >= 1),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    pending varchar(16) CHECK (pending IN ('WORKER', 'TRANSCRIBE', 'VERIFY', 'PUBLISH')),
    lease_token uuid,
    lease_until timestamptz,
    FOREIGN KEY (song_id, draft_version_id) REFERENCES public.karaoke_song_versions(song_id, id) ON DELETE CASCADE,
    CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
ALTER TABLE public.karaoke_import_receipts ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS karaoke_import_receipts_pending
    ON public.karaoke_import_receipts (lease_until, song_id) WHERE pending IS NOT NULL;
REVOKE ALL ON TABLE public.karaoke_import_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.karaoke_import_receipts TO service_role;
