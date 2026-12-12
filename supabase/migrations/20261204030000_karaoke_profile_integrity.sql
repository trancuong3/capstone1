BEGIN;

-- Hai policy cũ kiểm cùng một phiên bản. Policy tháng 11 đọc bảng nội bộ mà
-- authenticated không có SELECT, khiến cả truy vấn profile hợp lệ cũng lỗi 42501.
DROP POLICY IF EXISTS karaoke_musical_profiles_authenticated_published_read
    ON public.karaoke_musical_profiles;
-- Giữ policy published_reads hiện có dùng hàm kiểm publication. Giới hạn bổ sung
-- đồng bộ với guard của API, kể cả khi một policy permissive khác cho phép SELECT.
DROP POLICY IF EXISTS karaoke_musical_profiles_active_read ON public.karaoke_musical_profiles;
CREATE POLICY karaoke_musical_profiles_active_read ON public.karaoke_musical_profiles
    AS RESTRICTIVE FOR SELECT TO authenticated USING (
        EXISTS (SELECT 1 FROM public.profiles p
                WHERE p.id = (SELECT auth.uid()) AND p.active = 1 AND p.role IN ('parent', 'admin'))
        AND public.is_published_karaoke_song_version(song_version_id)
    );

-- childprofiles là bảng server-only. Hàm chỉ trả quyền trên hồ sơ bé của chính auth.uid().
CREATE SCHEMA IF NOT EXISTS viread_internal;
GRANT USAGE ON SCHEMA viread_internal TO authenticated;
CREATE OR REPLACE FUNCTION viread_internal.can_read_karaoke_practice(target_child uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.childprofiles c JOIN public.profiles p ON p.id = c.parentid
        WHERE c.id = target_child AND p.id = (SELECT auth.uid()) AND p.active = 1 AND p.role = 'parent'
    );
$$;
REVOKE ALL ON FUNCTION viread_internal.can_read_karaoke_practice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION viread_internal.can_read_karaoke_practice(uuid) TO authenticated;

-- Với lịch sử luyện, kiểm cả chủ bản ghi và chủ hiện tại của hồ sơ bé.
DROP POLICY IF EXISTS karaoke_practice_sessions_active_owner ON public.karaoke_practice_sessions;
CREATE POLICY karaoke_practice_sessions_active_owner ON public.karaoke_practice_sessions
    AS RESTRICTIVE FOR SELECT TO authenticated USING (
        parent_id = (SELECT auth.uid())
        AND viread_internal.can_read_karaoke_practice(child_id)
    );

-- Bản phân tích gắn với chính audio và lời đã dùng. Dọn cả hai nơi lưu cùng giao dịch
-- khi thay nguồn hoặc căn lại lời, giữ bản phân tích của các phiên bản khác.
CREATE OR REPLACE FUNCTION viread_internal.clear_stale_karaoke_profile()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.melody_profile := NULL;
    DELETE FROM public.karaoke_musical_profiles WHERE song_version_id = NEW.id;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION viread_internal.clear_stale_karaoke_profile() FROM PUBLIC;
DROP TRIGGER IF EXISTS karaoke_clear_stale_profile ON public.karaoke_song_versions;
CREATE TRIGGER karaoke_clear_stale_profile
    BEFORE UPDATE OF audio_sha256, reference_audio_sha256, lyrics ON public.karaoke_song_versions
    FOR EACH ROW WHEN (
        OLD.audio_sha256 IS DISTINCT FROM NEW.audio_sha256
        OR OLD.reference_audio_sha256 IS DISTINCT FROM NEW.reference_audio_sha256
        OR OLD.lyrics IS DISTINCT FROM NEW.lyrics
    ) EXECUTE FUNCTION viread_internal.clear_stale_karaoke_profile();

COMMIT;
