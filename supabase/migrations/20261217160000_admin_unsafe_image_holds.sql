-- Every catalog read and approval must honor an outstanding image hold,
-- including holds attached to another review of the same image. Keep only
-- the small set of flagged rows in this covering index.
CREATE INDEX IF NOT EXISTS idx_adminaiworkflows_unsafe_image_holds
    ON public.adminaiworkflows (pagerevisionid)
    INCLUDE (sourceimagesha256, imagesafetyimagesha256)
    WHERE imagesafetystatus = 'ADMIN_FLAGGED_UNSAFE';
