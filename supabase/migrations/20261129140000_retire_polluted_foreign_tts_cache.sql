-- Idempotently retire foreign TTS cache rows (e.g., eleven_flash_v2_5 or NULL model_version)
-- erroneously stored under local_* voice IDs so Vietnamese local_* voices never play polluted audio.

begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

do $$
begin
    if to_regclass('public.tts_audio_cache_entries') is not null then
        update public.tts_audio_cache_entries
           set status = 'DELETED',
               updated_at = now()
         where status = 'ACTIVE'
           and voice_id like 'local_%'
           and left(voice_id, 6) = 'local_'
           and (model_version is null or model_version not like 'vieneu%');
    end if;
end
$$;

commit;
