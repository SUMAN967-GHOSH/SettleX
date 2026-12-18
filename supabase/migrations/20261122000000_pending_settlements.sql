-- ============================================================================
-- SettleX Migration: 20261122000000_pending_settlements.sql
-- Durable pending trip settlements across devices (Issue #346)
--
-- A net trip settlement has two halves: the XLM transfer on Stellar and the
-- record_trip_settlement() RPC write. Previously, pending settlements were kept
-- only in localStorage, so opening the trip on another device after a transfer
-- landed but before recording succeeded allowed paying twice.
--
-- The client now mirrors signed/submitted pending settlements here, keyed by
-- (trip_id, from_member_id, to_member_id). While a row exists the sender's Pay
-- action is blocked across devices, and it is cleared automatically once
-- record_trip_settlement() inserts into public.trip_settlements (or when
-- Horizon confirms the transaction failed or expired).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pending_settlements (
    trip_id        UUID        NOT NULL REFERENCES public.trips(id) ON DELETE CASCADE,
    from_member_id TEXT        NOT NULL,
    to_member_id   TEXT        NOT NULL,
    from_wallet    TEXT        NOT NULL DEFAULT public.settlex_wallet(),
    to_wallet      TEXT        NOT NULL,
    amount         TEXT        NOT NULL,
    tx_hash        TEXT        NOT NULL,
    status         TEXT        NOT NULL DEFAULT 'signed',
    ledger         BIGINT,
    valid_until    TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (trip_id, from_member_id, to_member_id),
    CONSTRAINT pending_settlements_tx_hash_check CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT pending_settlements_status_check  CHECK (status IN ('signed', 'submitted')),
    CONSTRAINT pending_settlements_distinct_members CHECK (from_member_id <> to_member_id),
    CONSTRAINT pending_settlements_member_id_len CHECK (
        char_length(from_member_id) <= 128 AND char_length(to_member_id) <= 128
    ),
    CONSTRAINT pending_settlements_amount_len    CHECK (char_length(amount) <= 32),
    CONSTRAINT pending_settlements_wallet_len    CHECK (
        char_length(from_wallet) <= 56 AND char_length(to_wallet) <= 56
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_settlements_tx_hash
    ON public.pending_settlements(tx_hash);
CREATE INDEX IF NOT EXISTS idx_pending_settlements_from_wallet
    ON public.pending_settlements(from_wallet);

ALTER TABLE public.pending_settlements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Senders can view their pending settlements" ON public.pending_settlements;
CREATE POLICY "Senders can view their pending settlements" ON public.pending_settlements
    FOR SELECT
    USING (from_wallet = public.settlex_wallet());

DROP POLICY IF EXISTS "Senders can create pending settlements" ON public.pending_settlements;
CREATE POLICY "Senders can create pending settlements" ON public.pending_settlements
    FOR INSERT
    WITH CHECK (
        from_wallet = public.settlex_wallet()
        AND EXISTS (SELECT 1 FROM public.trips t WHERE t.id = pending_settlements.trip_id)
    );

DROP POLICY IF EXISTS "Senders can update their pending settlements" ON public.pending_settlements;
CREATE POLICY "Senders can update their pending settlements" ON public.pending_settlements
    FOR UPDATE
    USING (from_wallet = public.settlex_wallet())
    WITH CHECK (from_wallet = public.settlex_wallet());

DROP POLICY IF EXISTS "Senders can delete their pending settlements" ON public.pending_settlements;
CREATE POLICY "Senders can delete their pending settlements" ON public.pending_settlements
    FOR DELETE
    USING (from_wallet = public.settlex_wallet());

CREATE OR REPLACE FUNCTION public.pending_settlements_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS pending_settlements_touch_updated_at ON public.pending_settlements;
CREATE TRIGGER pending_settlements_touch_updated_at
    BEFORE UPDATE ON public.pending_settlements
    FOR EACH ROW EXECUTE FUNCTION public.pending_settlements_touch_updated_at();

CREATE OR REPLACE FUNCTION public.pending_settlements_clear_on_record()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    DELETE FROM public.pending_settlements
    WHERE trip_id = NEW.trip_id
      AND from_member_id = NEW.from_member_id
      AND to_member_id = NEW.to_member_id;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.pending_settlements_clear_on_record() FROM PUBLIC;

DROP TRIGGER IF EXISTS pending_settlements_clear_on_record ON public.trip_settlements;
CREATE TRIGGER pending_settlements_clear_on_record
    AFTER INSERT ON public.trip_settlements
    FOR EACH ROW EXECUTE FUNCTION public.pending_settlements_clear_on_record();

GRANT SELECT, INSERT, UPDATE, DELETE ON public.pending_settlements TO authenticated;
