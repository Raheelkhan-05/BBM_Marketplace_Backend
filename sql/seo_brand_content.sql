-- The text about each brand on its public page (admin page: Brand Content, /brand-content).
-- Run once in Supabase: SQL Editor -> paste -> Run. Safe to run again: it never changes a text that is already there.
-- Until this has run, brand pages show no brand text and the admin page asks for this file.

create table if not exists public.seo_brand_content (
    brand_key    text primary key check (brand_key = lower(btrim(brand_key)) and brand_key <> ''),
    draft        jsonb,                 -- being worked on, not public
    live         jsonb,                 -- what visitors and Google see
    published_at timestamptz,
    updated_by   text,
    updated_at   timestamptz not null default now()
);

-- Only the backend (service role) may touch this.
alter table public.seo_brand_content enable row level security;
revoke all on public.seo_brand_content from anon, authenticated;
grant all on public.seo_brand_content to service_role;

-- First texts, as drafts: nothing is public until an admin presses Publish.
insert into public.seo_brand_content (brand_key, draft, updated_by) values
('cfl', $brand${
 "display_name": "CFL",
 "meta_title": "CFL Bearings: Ball, Taper, Kingpin, Clutch | BBM",
 "meta_description": "CFL ball, taper roller, kingpin, clutch release and wheel bearings for workshops and dealers. Compare wholesale price and MOQ on BBM.",
 "intro": "CFL is a bearing brand. On BBM the CFL range covers bearings for vehicles and for machines: ball, taper roller, cylindrical roller, spherical roller, needle roller and thrust bearings, as well as kingpin, clutch release, centre and wheel bearings. Many listings name the vehicle or the original part number, so a garage or spare parts dealer can match the bearing to the job. Factories and maintenance teams can pick pillow block and insert bearings by their number.",
 "website": "",
 "sections": [
  {
   "heading": "Bearings for vehicles",
   "text": "The vehicle side of the CFL range includes kingpin bearings, clutch release bearings, centre bearing assemblies, steering bearings, water pump bearings, belt tensioners, and wheel bearings with hub units. Where a listing gives a vehicle model or an OEM number, compare it with the number on the old part or in the vehicle's parts book before you order."
  },
  {
   "heading": "Bearings for machines",
   "text": "For motors, pumps, gearboxes and conveyors, CFL listings include ball, cylindrical roller, spherical roller, taper roller, thrust, needle roller and four point contact bearings. Pillow block, UCF flange and insert bearings are listed for shafts that need a ready housing or an insert."
  },
  {
   "heading": "How to choose the right bearing",
   "text": "Start with the number stamped on the old bearing. If it cannot be read, measure the inner diameter, outer diameter and width. Letters after the number also matter: they can describe the seals, the cage or the internal clearance, so two bearings with the same basic number may not be the same part."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "How do I find the CFL bearing for my vehicle?",
   "a": "Open the bearing type, for example kingpin or clutch release, and look for your vehicle model or OEM number in the product name. Match it with the number on the old part before ordering."
  },
  {
   "q": "Can I replace a bearing of another brand with CFL?",
   "a": "Standard bearing numbers describe the main dimensions, so the same number is the usual starting point. Also check the letters after the number, because they describe seals, cage and clearance."
  },
  {
   "q": "How do I compare prices of CFL bearings?",
   "a": "Open a product on BBM to see the sellers, their wholesale price with and without GST, the minimum order quantity and the delivery details."
  }
 ]
}$brand$::jsonb, 'First draft'),
('capizol', $brand${
 "display_name": "Capizol",
 "meta_title": "Capizol Grease: AP-3, EP-2, MP-3, Lithium | BBM",
 "meta_description": "Capizol calcium, lithium and lithium complex grease in 18 kg and 180 kg packs for workshops and factories. Compare wholesale price on BBM.",
 "intro": "Capizol is a grease brand for vehicles and machines. On BBM the Capizol range includes AP-3 red calcium base grease, EP-2 golden grease, EP-2 green lithium grease, MP-3 grease and Redgel lithium complex grease. Packs of 18 kg suit garages and small workshops, and 180 kg barrels of AP-3 and EP-2 golden suit factories, fleets and dealers who use or sell grease in bulk. The right grade depends on load, temperature and contact with water.",
 "website": "",
 "sections": [
  {
   "heading": "Which Capizol grease is for what",
   "text": "AP-3 is a calcium base grease. Calcium greases are commonly chosen where parts meet water, such as chassis points. EP stands for extreme pressure: EP greases carry additives for heavily loaded bearings and joints. Lithium greases are widely used for general bearing lubrication, and lithium complex greases are normally chosen when the bearing runs hotter."
  },
  {
   "heading": "What the numbers 2 and 3 mean",
   "text": "The number in names like EP-2 or MP-3 normally refers to the NLGI grade, which tells how stiff the grease is. Grade 2 is softer and is the common choice for greasing with a gun. Grade 3 is stiffer and stays in place better where grease tends to leak out. Follow the grade given in the machine or vehicle manual."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "Which pack sizes of Capizol grease are available?",
   "a": "Capizol listings on BBM come in 18 kg packs. AP-3 red calcium base grease and EP-2 golden grease are also listed in 180 kg barrels."
  },
  {
   "q": "Can I mix two different greases?",
   "a": "It is better not to. Greases with a different base, for example calcium and lithium, may become too soft or too hard when mixed. Clean out the old grease first, or ask the seller for compatibility information."
  },
  {
   "q": "What is the difference between AP-3 and EP-2?",
   "a": "AP-3 is listed as a calcium base grease of the stiffer grade 3. EP-2 is a grade 2 grease with extreme pressure properties for higher loads. Choose by load, speed, temperature and what the manual asks for."
  }
 ]
}$brand$::jsonb, 'First draft'),
('securust', $brand${
 "display_name": "Securust",
 "meta_title": "Securust VCI Bags, Film and Paper | BBM",
 "meta_description": "Securust VCI bags, film rolls, VCI paper and poly-laminated paper for packing metal parts. Compare wholesale price and MOQ on BBM.",
 "intro": "Securust is a packaging brand for metal parts that can rust in storage or transport. On BBM the range includes VCI bags, 3D bags, flap type bags, VCI film and tube rolls, VCI paper rolls and sheets, and poly-laminated paper. VCI means volatile corrosion inhibitor: the material gives off a vapour that settles on the metal inside the pack and helps to slow down rust. Typical buyers are makers of auto parts, machine shops, exporters and packaging dealers.",
 "website": "",
 "sections": [
  {
   "heading": "Securust product range",
   "text": "Bags are listed in several sizes and as flat, 3D and flap type bags, with film thickness given in micron, for example 75 or 100 micron. Film comes as rolls and tube rolls. VCI paper is listed as rolls and as cut sheets. Poly-laminated paper is listed non-printed, as rolls and sheets, for wrapping and for lining cartons."
  },
  {
   "heading": "Bag, film or paper: how to choose",
   "text": "A VCI bag is quick to use for single parts and kits. Tube roll is cut to length, which helps when the parts differ in size. VCI paper is used to wrap parts or to place between layers. A 3D bag fits a carton, crate or pallet. Whatever you choose, the metal should be clean and dry, and the pack should be closed well so that the vapour stays inside."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "What does VCI mean?",
   "a": "VCI stands for volatile corrosion inhibitor. The packaging releases a vapour that forms a very thin layer on the metal and helps to slow down rust while the pack stays closed."
  },
  {
   "q": "Do I need to oil the part before packing it in VCI?",
   "a": "Often VCI packaging is used so that parts can be packed without oil, but it depends on the metal, the storage time and the route. Ask the seller, and test with your own part first."
  },
  {
   "q": "What do I need to know before ordering bags?",
   "a": "Measure the length, width and height of the part or carton, decide how thick the film should be in micron, and check whether you need a flat, 3D or flap type bag."
  }
 ]
}$brand$::jsonb, 'First draft'),
('flamix', $brand${
 "display_name": "Flamix",
 "meta_title": "Flamix Hydraulic Oil, Grease, Cutting Oil | BBM",
 "meta_description": "Flamix AW46, AW68 and HLP 68 hydraulic oil, AP-3 grease, engine oil and cutting oil. Compare wholesale price and MOQ on BBM.",
 "intro": "Flamix is a brand of oils and greases for workshops and factories. On BBM the range includes hydraulic oil in AW46, AW68 and HLP 68, AP-3 A grade grease, Mono 40 engine oil, and metal working fluids such as Metalix mineral cutting oil, Rustguard Eco and Rustic 675. Hydraulic oil is listed in 26 L cans and 210 L barrels, so a buyer can order for one machine or for a whole plant.",
 "website": "",
 "sections": [
  {
   "heading": "Flamix product range",
   "text": "For hydraulic systems there are AW46, AW68 and HLP 68 oils. For greasing there is AP-3 A grade grease in 18 kg packs. For metal work there is Metalix mineral cutting oil in 210 L, and Rustguard Eco and Rustic 675 in 26 L. Mono 40 is listed as an engine oil."
  },
  {
   "heading": "AW46 or AW68",
   "text": "The number is the ISO viscosity grade: 68 is thicker than 46. The machine maker decides which grade fits the pump, so check the plate or the manual first. As a general rule thicker oil is used when the system runs hotter, and thinner oil helps at cold start. Do not mix grades to top up without checking."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "Which packs of Flamix hydraulic oil can I buy?",
   "a": "AW46 and AW68 hydraulic oil are listed on BBM in 26 L and 210 L. HLP 68 is listed in 210 L."
  },
  {
   "q": "What does AW mean in hydraulic oil?",
   "a": "AW stands for anti-wear. These oils contain additives that help to protect the pump and other moving parts of a hydraulic system."
  },
  {
   "q": "Which grade does my machine need?",
   "a": "Use the ISO viscosity grade given in the machine manual or on the hydraulic tank, for example 46 or 68. If it is missing, ask the machine maker before changing the grade."
  }
 ]
}$brand$::jsonb, 'First draft'),
('zerust', $brand${
 "display_name": "Zerust",
 "meta_title": "Zerust Axxanol Rust Preventive and VCI Paper | BBM",
 "meta_description": "Zerust Axxanol 33 and 34CD, ZeVerP 11W and MM VCI paper to protect metal parts. Compare wholesale price and MOQ on BBM.",
 "intro": "Zerust is a brand for protecting metal against rust in storage and transport. It belongs to Northern Technologies International Corporation (NTIC) of the USA. On BBM the Zerust range includes the Axxanol rust preventives 33, 33CD and 34CD, ZeVerP 11W TP in 35 L and 210 L, and MM VCI paper. These products are used by machine shops, auto part makers, steel processors and exporters who must keep finished parts clean until they reach the customer.",
 "website": "https://www.zerust.com/",
 "sections": [
  {
   "heading": "Zerust product range",
   "text": "Axxanol is the name of the Zerust rust preventive liquids. On BBM you will find Axxanol 33, 33CD and 34CD. ZeVerP 11W TP is listed in 35 L and 210 L packs, and MM paper is a VCI paper listed as a roll of 1 m x 100 m."
  },
  {
   "heading": "Liquid or VCI paper",
   "text": "A rust preventive liquid is applied on the metal, for example by dipping, brushing or spraying, and leaves a protective film. VCI paper is wrapped around the part or placed in the box and gives off a vapour that helps to protect the metal while the pack stays closed. Which one fits depends on the metal, the storage time and whether the part must be free of oil for the next step."
  }
 ],
 "facts": [
  {
   "label": "Brand owner",
   "value": "Northern Technologies International Corporation (NTIC)",
   "source": "https://www.zerust.com/"
  },
  {
   "label": "Country",
   "value": "USA",
   "source": "https://www.ntic.com/"
  }
 ],
 "faqs": [
  {
   "q": "Who makes Zerust?",
   "a": "Zerust is a brand of Northern Technologies International Corporation (NTIC), a company based in Minnesota, USA."
  },
  {
   "q": "What is Zerust Axxanol used for?",
   "a": "Axxanol products are rust preventives for metal parts. They are applied after machining or cleaning to protect the surface during storage and transport."
  },
  {
   "q": "Which pack sizes are listed?",
   "a": "ZeVerP 11W TP is listed in 35 L and 210 L, and Axxanol 33 is also listed in 210 L. Open a product to see the pack sizes sellers offer now."
  }
 ]
}$brand$::jsonb, 'First draft')
on conflict (brand_key) do nothing;

notify pgrst, 'reload schema';
