-- Google title and description of the Home page (audit items 24 and 25).
-- Run once in Supabase: SQL Editor -> paste -> Run. A saved text wins over the one in the code, so this is needed.
-- Old title: BBM – Wholesale Marketplace for Verified Sellers India
update public.seo_metadata
   set meta_title = 'BBM Marketplace: B2B Wholesale Marketplace in India',
       og_title = 'BBM Marketplace: B2B Wholesale Marketplace in India',
       meta_description = 'Compare wholesale prices, MOQ and delivery from sellers across India on BBM Marketplace, the B2B marketplace by Brand Brigade Marketing, Rajkot.',
       og_description = 'Compare wholesale prices, MOQ and delivery from sellers across India on BBM Marketplace, the B2B marketplace by Brand Brigade Marketing, Rajkot.',
       updated_by = 'owner', updated_at = now()
 where slug = '/';
