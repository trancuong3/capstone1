BEGIN;
-- Mọi bài cũ giữ NULL và tiếp tục dùng audio_path. Hai nguồn dùng lại cột reference có sẵn.
ALTER TABLE public.karaoke_song_versions ADD COLUMN audio_layout varchar(16),
    ADD CONSTRAINT karaoke_manual_audio_layout CHECK (
        audio_layout IS NULL OR
        (audio_layout IN ('VOCAL_GUIDE', 'INSTRUMENTAL', 'PAIR', 'PAIR_REVIEWED')
         AND audio_path IS NOT NULL
         AND (audio_layout NOT IN ('PAIR','PAIR_REVIEWED') OR reference_audio_path IS NOT NULL)
         AND (audio_layout <> 'PAIR_REVIEWED' OR state IN ('PUBLISHED','SUPERSEDED')))
    );
COMMIT;
