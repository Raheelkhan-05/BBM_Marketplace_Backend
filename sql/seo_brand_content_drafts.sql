-- Rewritten first texts for five brands, each with its own content (30 Dec 2026).
-- Run once in Supabase: SQL Editor -> paste -> Run. Needs seo_brand_content.sql first.
-- They arrive as DRAFTS: open the admin page "Brand Content", read them and press Publish.
-- Only replaces the untouched first drafts. A text that an admin has changed stays as it is.

update public.seo_brand_content
   set draft = $brand${
 "display_name": "CFL",
 "meta_title": "CFL Bearings by Number, Vehicle and OEM Code | BBM",
 "meta_description": "Find CFL bearings by number or vehicle: 33206 taper roller, UCP 205, 51206 thrust, Tata and Ashok Leyland kingpin. Compare price and MOQ on BBM.",
 "intro": "Looking for a bearing by its number? CFL listings are named the way a mechanic asks for them: taper roller 33206 or 32314, thrust 51206, pillow block UCP 205, four point contact QJ 309. For trucks, many kingpin bearings carry the OEM code and the models they fit, such as Tata 1312 and 1613 or Ashok Leyland. This helps spare parts counters, truck garages and plant maintenance teams, who usually have the old part in hand and need the same one again.",
 "website": "",
 "sections": [
  {
   "heading": "Reading a CFL listing",
   "text": "Take UCP 205 MM. UCP is the pillow block type, 205 is the size code, and MM tells you the shaft size is metric. INCH in the name means an inch shaft, so UCF 204 MM and UCF 204 INCH cannot replace each other. In QAJ 309 C2, the C2 stands for an internal clearance smaller than normal."
  },
  {
   "heading": "Parts for trucks and cars",
   "text": "Kingpin, clutch release, steering, water pump, belt tensioner, centre bearing assembly and wheel bearings each have their own family. Open the family and search your model. One kingpin listing can fit several trucks, so read the full product name to the end before you decide."
  },
  {
   "heading": "If the number has worn off",
   "text": "Clean the bearing and measure three things: inner diameter, outer diameter and width. Then count the rows of balls or rollers and check for rubber or metal seals. With these details a seller can usually tell you the number."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "Are CFL inch and metric bearings interchangeable?",
   "a": "No. The shaft hole is different even when the type and size code look the same. Check whether the listing says MM or INCH."
  },
  {
   "q": "Why does one kingpin listing name several trucks?",
   "a": "The same bearing size is used in more than one model. The listing puts these models together so that you can find it from any of them. Match the OEM code as well."
  },
  {
   "q": "What does C2 or C3 after a bearing number mean?",
   "a": "It describes the space between the rolling parts. C2 is tighter than normal and C3 is looser. Keep the same marking as the old bearing unless the machine maker says otherwise."
  }
 ]
}$brand$::jsonb, updated_by = 'Second draft', updated_at = now()
 where brand_key = 'cfl'
   and coalesce(draft, live) ->> 'intro' = 'CFL is a bearing brand. On BBM the CFL range covers bearings for vehicles and for machines: ball, taper roller, cylindrical roller, spherical roller, needle roller and thrust bearings, as well as kingpin, clutch release, centre and wheel bearings. Many listings name the vehicle or the original part number, so a garage or spare parts dealer can match the bearing to the job. Factories and maintenance teams can pick pillow block and insert bearings by their number.';

update public.seo_brand_content
   set draft = $brand${
 "display_name": "Capizol",
 "meta_title": "Capizol AP-3, EP-2, MP-3 and Redgel Grease | BBM",
 "meta_description": "Golden or green EP-2, red AP-3, MP-3 or Redgel? Compare Capizol grease in 18 kg and 180 kg by type, wholesale price and minimum order on BBM.",
 "intro": "Golden EP-2, green lithium EP-2, red calcium AP-3, MP-3 and a lithium complex called Redgel: the Capizol list is short, and every item on it is a grease. What separates them is the thickener and the stiffness, not the colour. Garages mostly need an 18 kg pack. AP-3 and golden EP-2 also come in 180 kg for plants, fleets and dealers who go through grease quickly.",
 "website": "",
 "sections": [
  {
   "heading": "Calcium, lithium or lithium complex",
   "text": "AP-3 uses a calcium base, a type known for standing up to water, so it is a common pick for chassis points and wet areas. Lithium grease is the everyday choice for bearings. Redgel is a lithium complex grease, the type normally used where a bearing runs too hot for plain lithium grease."
  },
  {
   "heading": "Colour is not a grade",
   "text": "Red, golden and green mostly come from dye, which helps a workshop see which grease was used last. Two red greases can be completely different inside. Order by the letters and the number, for example EP-2, and not by colour alone."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "Which is stiffer, EP-2 or MP-3?",
   "a": "MP-3. The number normally follows the NLGI scale, where 3 is stiffer than 2. Softer grease moves more easily through a grease gun, and stiffer grease stays better in place."
  },
  {
   "q": "Can green EP-2 go on top of old AP-3?",
   "a": "Better not. One is lithium and the other is calcium, and mixed thickeners can turn soft and run out. Push out or wipe off the old grease first."
  },
  {
   "q": "Which Capizol greases come in 180 kg?",
   "a": "The red AP-3 calcium grease and the golden EP-2. The others are listed in 18 kg."
  }
 ]
}$brand$::jsonb, updated_by = 'Second draft', updated_at = now()
 where brand_key = 'capizol'
   and coalesce(draft, live) ->> 'intro' = 'Capizol is a grease brand for vehicles and machines. On BBM the Capizol range includes AP-3 red calcium base grease, EP-2 golden grease, EP-2 green lithium grease, MP-3 grease and Redgel lithium complex grease. Packs of 18 kg suit garages and small workshops, and 180 kg barrels of AP-3 and EP-2 golden suit factories, fleets and dealers who use or sell grease in bulk. The right grade depends on load, temperature and contact with water.';

update public.seo_brand_content
   set draft = $brand${
 "display_name": "Securust",
 "meta_title": "Securust VCI Bags, Film Rolls and Paper for Metal | BBM",
 "meta_description": "Stop rust between factory and customer: Securust VCI flap bags, tube film and laminated paper. Compare sizes, micron and MOQ on BBM.",
 "intro": "Rust often starts after a part has left the machine: in the store room, inside a container, during the monsoon. Securust packaging is made for that gap. Its VCI bags, tube film and paper give off a corrosion inhibitor as vapour, which protects the metal while the pack stays closed. Sizes run from an 8 inch tube roll for small turned parts to large bags with a flap that hold a full carton or crate.",
 "website": "",
 "sections": [
  {
   "heading": "Match the pack to the part",
   "text": "Mixed small parts: use tube film and cut each piece to length. The same part every day: a flat bag in a fixed size is faster. A loaded box or crate: a bag with a flap closes over the top. Flat sheets, rings and gears: put VCI paper between the layers."
  },
  {
   "heading": "Four steps that decide the result",
   "text": "Let the part cool down. Remove coolant, sweat marks and chips. Handle it with clean gloves. Close the pack the same day and keep it closed. VCI slows down new rust, but it does not remove rust that is already there."
  },
  {
   "heading": "Two details in the product names",
   "text": "First, VCI: most poly-laminated rolls and sheets here do not mention it, so for rust protection pick a paper that says VCI. Second, the unit: 1200X800X650 and 52X35X25 are both bags, but the first looks like millimetres and the second like inches. Confirm the unit with the seller before you order."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "Is 75 or 100 micron film better?",
   "a": "Thicker film resists tearing by sharp edges and heavy parts. Thinner film costs less material and is easier to fold. For light parts with smooth edges the thinner one is often enough."
  },
  {
   "q": "Does a VCI bag still work after opening?",
   "a": "The vapour escapes while the bag is open, and builds up again once it is closed. Open it for a short time only, and replace bags that are torn."
  },
  {
   "q": "How do I choose the size of a flap bag?",
   "a": "Measure length, width and height of the carton or crate from outside, and add some space so that the bag can be folded and sealed."
  }
 ]
}$brand$::jsonb, updated_by = 'Second draft', updated_at = now()
 where brand_key = 'securust'
   and coalesce(draft, live) ->> 'intro' = 'Securust is a packaging brand for metal parts that can rust in storage or transport. On BBM the range includes VCI bags, 3D bags, flap type bags, VCI film and tube rolls, VCI paper rolls and sheets, and poly-laminated paper. VCI means volatile corrosion inhibitor: the material gives off a vapour that settles on the metal inside the pack and helps to slow down rust. Typical buyers are makers of auto parts, machine shops, exporters and packaging dealers.';

update public.seo_brand_content
   set draft = $brand${
 "display_name": "Flamix",
 "meta_title": "Flamix AW46, AW68, HLP 68 Oil and Cutting Fluid | BBM",
 "meta_description": "Oil for the press, cutting oil for the lathe, grease for the bearings: compare Flamix 26 L and 210 L packs, wholesale price and MOQ on BBM.",
 "intro": "One workshop, many machines: that is how the Flamix list reads. The press takes AW46 or AW68 hydraulic oil. The lathe takes Metalix mineral cutting oil, and its slideways take Waylube 68. Bearing points take AP-3 A grade grease, and an older engine that asks for a single grade takes Mono 40. Small units can begin with a 26 L pack of hydraulic oil, while plants that top up every week can order the same oil in 210 L.",
 "website": "",
 "sections": [
  {
   "heading": "What goes where",
   "text": "Press, injection moulding machine or loader: AW46, AW68 or HLP 68. Turning, drilling and milling: Metalix mineral cutting oil. Slideways of machine tools: Waylube 68, because way oil is made to stay on a sliding surface. Rustguard Eco and Rustic 675 come in 26 L. Ask the seller for their data sheet to see which step they suit."
  },
  {
   "heading": "AW and HLP on the drum",
   "text": "AW means anti-wear. HLP is the name in the German DIN standard for the same family of anti-wear hydraulic oil. The number behind it is the viscosity: 68 is thicker than 46. That is why AW68 and HLP 68 are often compared with each other."
  }
 ],
 "facts": [],
 "faqs": [
  {
   "q": "Can I use AW68 instead of AW46?",
   "a": "Only if the machine maker allows it. Thicker oil makes the pump work harder at cold start, and oil that is too thin protects less when the system is hot."
  },
  {
   "q": "Is mineral cutting oil mixed with water?",
   "a": "Neat cutting oils are used as they are, soluble oils are mixed with water. Ask the seller which type Metalix is before you fill the tank."
  },
  {
   "q": "What is a mono grade engine oil?",
   "a": "An oil with one viscosity grade, such as 40. Multigrade oils carry two numbers with a W between them. Use it only where the engine manual asks for a single grade."
  }
 ]
}$brand$::jsonb, updated_by = 'Second draft', updated_at = now()
 where brand_key = 'flamix'
   and coalesce(draft, live) ->> 'intro' = 'Flamix is a brand of oils and greases for workshops and factories. On BBM the range includes hydraulic oil in AW46, AW68 and HLP 68, AP-3 A grade grease, Mono 40 engine oil, and metal working fluids such as Metalix mineral cutting oil, Rustguard Eco and Rustic 675. Hydraulic oil is listed in 26 L cans and 210 L barrels, so a buyer can order for one machine or for a whole plant.';

update public.seo_brand_content
   set draft = $brand${
 "display_name": "Zerust",
 "meta_title": "Zerust Axxanol and ZeVerP Rust Preventives | BBM",
 "meta_description": "Zerust rust preventives from NTIC, USA: Axxanol 33, 33CD, 34CD, ZeVerP 11W TP and MM VCI paper. Compare packs, price and MOQ on BBM.",
 "intro": "Behind the Zerust name stands Northern Technologies International Corporation (NTIC), a corrosion protection company from Minnesota in the USA. Its products cover the days or months between machining a part and using it. On BBM you will mainly find liquids: Axxanol 33, the CD versions 33CD and 34CD, and ZeVerP 11W TP. For dry packing there is MM paper, a VCI paper on a roll of 1 m x 100 m.",
 "website": "https://www.zerust.com/",
 "sections": [
  {
   "heading": "Oil film or dry paper",
   "text": "A liquid reaches threads, holes and inner surfaces, but the next user may have to clean it off. Paper keeps the part dry and ready to assemble, but it needs a closed pack to work. Many exporters use both: a thin film on the part and VCI paper around it."
  },
  {
   "heading": "Questions for your first order",
   "text": "Ask the seller for the technical data sheet and check four points: which metals it is meant for, how long it protects indoors and under a roof, how the film is removed, and how much area one litre covers. Then try it on a few of your own parts before you change the whole line."
  }
 ],
 "facts": [
  {
   "label": "Brand owner",
   "value": "Northern Technologies International Corporation (NTIC)",
   "source": "https://www.zerust.com/"
  },
  {
   "label": "Head office",
   "value": "Minnesota, USA",
   "source": "https://www.ntic.com/"
  }
 ],
 "faqs": [
  {
   "q": "Is Zerust an Indian brand?",
   "a": "No. The brand belongs to NTIC, which has its head office in Minnesota, USA."
  },
  {
   "q": "Which pack of ZeVerP 11W TP can I order?",
   "a": "It is listed on BBM in 35 L and 210 L."
  }
 ]
}$brand$::jsonb, updated_by = 'Second draft', updated_at = now()
 where brand_key = 'zerust'
   and coalesce(draft, live) ->> 'intro' = 'Zerust is a brand for protecting metal against rust in storage and transport. It belongs to Northern Technologies International Corporation (NTIC) of the USA. On BBM the Zerust range includes the Axxanol rust preventives 33, 33CD and 34CD, ZeVerP 11W TP in 35 L and 210 L, and MM VCI paper. These products are used by machine shops, auto part makers, steel processors and exporters who must keep finished parts clean until they reach the customer.';

