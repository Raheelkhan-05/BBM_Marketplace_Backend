-- Wallet WhatsApp messages: remembers that a seller was already told "your listings are stopped",
-- so the message goes out once, and the "live again" message follows after the top-up.
-- Safe to run more than once. Changes nothing if the column is already there.
alter table public.seller_wallets
    add column if not exists low_balance_notified boolean not null default false;

notify pgrst, 'reload schema';
