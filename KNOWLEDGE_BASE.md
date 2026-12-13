# KNOWLEDGE_BASE.md: shared guest-facing facts (DRAFT)

**Status:** draft on branch `bot-tuning` (2026-10-17). Nothing is written to Firestore yet; the bot reads the built-in seed.
**Readers:** the WhatsApp bot today; a future Booking.com inbox answerer; any page that needs the same facts.
**Code:** `whatsapp-functions/knowledge/` (`seed.js`, `knowledgeBase.js`, `promptTemplate.js`, tests).

## Idea in one paragraph

Facts (addresses, prices, WiFi, check-in times, media links, fixed replies) live in one knowledge base (KB). Rules (tone, when to escalate, when to stay silent) stay in each answerer's prompt. The WhatsApp bot's prompt is now a template: every fact is a `{{path}}` placeholder filled from the KB. With the seed, the rendered prompt is identical, character for character, to the old prompt (a test checks the SHA-256). Change a fact in one place, and every answerer gets it.

## Where it lives

| Layer | What | Who writes |
|---|---|---|
| `knowledge/seed.js` | The facts as they were in the bot prompt on 2026-10-17, word for word, plus structured fields | Code (reviewed commits) |
| Firestore `kb_*` collections (optional) | Overrides, by id. A doc is deep-merged over the seed entry with the same id | Admin only (needs Firestore rules before use) |

`loadKnowledgeBase(db)` reads `kb_properties`, `kb_units`, `kb_unit_types`, `kb_policies` and `kb_media`, merges them over the seed, and caches the result for 5 minutes. It is read-only. On any error, or if an edit would remove a fact the prompt needs, it falls back to the seed, so the bot never stops.

## Shape

```text
properties/{propertyId}
  name, roomPrefixes[], botAnswers (true only for shartava), address, landmark, mapsUrl,
  checkInTime, checkOutTime, checkinPageUrl, addressLine, entrance{apartments,rooms},
  nearby{pharmacyKa, shopKa}, source
  ids: shartava, freedom_square, orbeliani, vgl, xcv, abashidze

unitTypes/{typeId}
  name, kitchen, balcony, maxGuests, maxBabies, beds[], bathrooms, description (the prompt's sentence)
  ids: triple, superior, threeBedroom

units/{roomCode}
  property, type, displayName  (no WiFi: see below)
  ids: 0-1..0-5, 6-1..6-4, 7-1, 7-2, 7-4, tab-1..3, orb-1..3, vgl-st1/st2/ap3/ap4, xcv-1/2, abashidze

policies/{policyId}
  appliesTo[] (property ids or "all"), reply{en, ka} (fixed replies, word for word),
  structured fields (e.g. parking.pricePerDay, cleaning.prices.room), mediaId (bot tag name)
  ids: checkin, checkout, earlyCheckin, lateCheckout, parking, bagStorage, hotWater, cleaning,
       trash, smoking, pets, gym, booking, airportTransfer, wifi, access, gas, amenities, tv,
       laundry, longStay, houseRules, entrance, extraGuests, rebooking, proofOfStay, notOffered

media/{topic}
  permanent public links (Cloudinary maxela/info/), never Meta media ids (they expire)
```

Text fragments used by the bot prompt are kept exactly as they were in the prompt (for example `policies.parking.reply.en`). Structured fields next to them (for example `policies.parking.pricePerDay: 15`) are for other readers. **When you change a fact, change both**; a test can be added per field later.

## How the WhatsApp bot uses it

1. `renderSystemPrompt(kb)` fills `promptTemplate.js`. Its fact paths are listed by `templatePaths()`.
2. `unitFactLines(kb, roomCode, wifi)` adds the guest's own unit to the guest context (type, kitchen, guest count, and the WiFi passed in), only for properties with `botAnswers: true`.
3. **WiFi is not in the KB.** The only source is the check-in page data, `checkin_apartments/{roomCode}` `wifiName` / `wifiPass` (`loadUnitWifi`, which selects only those two fields). Several units share one network (7-1, 7-2 and 7-4 use "Maxela 7-4"; 0-1..0-5 use "Premium Apartments"), so there is no pattern. Unknown unit: the bot asks for the booking name or escalates, never guesses.
4. No check-in form for the phone: `bookingLookup.js` searches `reservations` by a confirmation number or the full name the guest wrote. Found: the room and dates come from it. Not found: "new bookings take up to 10 minutes". Never assumes Shartava.
5. The bot answers only Shartava guests. For other properties the code stays silent and alerts the owner (`stayRules.js`), so their KB entries are for other readers.

## How a Booking.com answerer would use it

- Find the property from the booking's room code: `propertyIdForRoom(kb, roomCode)`.
- Answer only from `properties[id]`, `units[roomCode]`, `unitTypes[...]` and `policies` whose `appliesTo` includes the property or `"all"`.
- Keep the same safety rules as the bot: decisions (early check-in, late checkout, discounts, room changes) go to the owner. Never send door or smart lock codes; the only code guests may get is the bag storage code in `policies.bagStorage`.
- If a fact for that property is missing (for example VGL has no address yet), say the team will check. Never guess.

## Rules for the KB

- No door or smart lock codes, ever (`doorCode` and `tuyaDeviceId` fields are dropped even if a Firestore doc has them). The bag storage code is the one exception.
- Facts only, no behaviour: "when to escalate" belongs in the prompt, not here.
- Every non-seed value should carry a `source` (for example `checkin_admin/config.locationInfo`).
- Before the first Firestore write: add Firestore rules so only admins can write `kb_*`. `globals/config` is publicly readable today, so don't copy that pattern.

## Owner decisions (2026-10-17)

| Fact | Decision |
|---|---|
| Shartava address | "Zhiuli Shartava 35/37, near Clean House Market", maps link `maps.app.goo.gl/fSW3iLsu4MxghzGRA` (opens the named place 35/37; the old bot link opened only a bare pin). Same link as `checkin_admin/config.locationInfo`. |
| Parking maps link | `maps.app.goo.gl/MruPY7q5RB1trNCz9`, the parking under Carrefour City on Shartava (the old bot link opened the same place). Same link as `checkin_admin/config.parkingInfo`. |
| Cleaning price | Room 30 / Apartment 50 / 3-bedroom 70 GEL (the bot is right). The guest page service shows 70 for everyone: a website fix, still open. |
| 3-bedroom capacity | 11 guests + 1 baby (baby bed). |
| WiFi | Only from the check-in page data (exact name and password), no pattern. |
| Refund | A normal escalation (short polite reply + [ESCALATE]), not "angry". |
| New booking not found | Not in our system yet: "new bookings take up to 10 minutes, try again in about 10 minutes". In the system: the couldn't-verify flow. |
| Unknown location | Never assume Shartava: ask for the name on the booking (or the dates), else escalate. |

| Room type (18 Oct) | Booking.com / Expedia only for new bookings, prices and availability; questions about a stay are answered or escalated. Lead with what the unit has: Superior Apartment = "two rooms in total: a separate bedroom with a double bed, and a second double bed in the living room, divided by curtains. It has a kitchen and fits up to 6 guests." (`unitTypes.superior.layout`). Expected something else: apologize, explain, escalate. Photos of their unit: escalate. |
| Parking behind the building (18 Oct) | Residents only, no key, about 30 spaces for about 400 families (`policies.parking.behindBuilding`, fixed EN / KA replies for the first and the repeated question). |
| Refund in Georgian (20 Oct) | A Georgian guest always gets the Georgian reply: "შევამოწმებ და მალე მოგწერთ." + [ESCALATE]. |
| Payment questions (20 Oct) | A guest with a booking asking how or when to pay: "check and get back" + [ESCALATE]; the bot never explains payment methods. |
| Admin settings (20 Oct) | `checkin_admin/config.locationInfo` MAXELA / ROOMS / BIG_APT address = "Zhiuli Shartava 35/37, near Clean House Market" (same 35/37 maps link as the bot); `parkingInfo.BIG_APT.parkingMapsUrl` = the Carrefour garage link. |
| Checked in (26 Oct) | A guest who says they have checked in / settled in gets only a short warm wish: "Hi, have a comfortable stay, and if you need anything, just message me." / Georgian reference 36. Georgian replies never open with "კარგია" or "სიამოვნებით" ("არაფრის, სიამოვნებით" only answers a plain thank you). A guest-context line (`languageHint.js`) tells the model when the newest message is in Latin letters, so the Georgian sentence does not pull English guests into Georgian. |
| Checkout day (28 Oct) | The guest context says (computed in code, Tbilisi time) whether today is the checkout day, whether 12:00 has passed and whether the stay has ended. "We left / checked out" after that gets only a goodbye ("Thank you for letting us know. Have a safe trip, we hope to see you again." / Georgian reference 37). Late checkout: always "Let me check availability based on the next guest arrival..." + [ESCALATE], never a refusal. "We'll check out at 9:30" gets the keys line (keys inside, close the door). |
| Trash (3 Nov) | Shartava bins are in front of the building, on the left side; everything together, no sorting, at any time (`policies.trash`, EN / Georgian reference 38). Never "the cleaning staff will take it" unless the guest booked a paid cleaning and asks about that cleaning, and never "leave it by the door". Whether it must go out before checkout has no owner answer yet: "let me check" + [ESCALATE]. |
| 50 answers (22 Nov) | From the owner's answer sheet on what the bot could not answer. Per unit type (`unitTypes.*.amenities`): washing machine and drying rack in the Superior and 3 Bedroom, none in the Triple Room ("Deluxe Room City View" on Expedia, `expediaName`), which uses the paid laundry service (collected at the chosen time, back the same day, no socks or underwear); iron and board in the apartments, one shared set in the Triple Rooms' hallway; smart TV (TV remote, HDMI input, second remote) in the apartments, Silknet in the Triple Rooms; balcony in the apartments; Triple Room fridge, kettle, microwave, entrance on the first floor. Every unit (`policies.amenities`): hair dryer, toiletries refilled on request, radiators and an AC that heats, free baby bed on request, no slippers, adapters, extra beds or dishwasher. Detergent on request until 18:00. Towel and sheet change free every 7 nights (decided in code, `stayLengthLines`), not for shorter stays. Quiet hours 22:00 to 08:00, daytime visitors only, no parties, children welcome. QR code for entrance and elevator, changes every 24 hours, no magnet card, lost key 30 GEL. 6 Superior Apartments in 3 designs, same size, assigned on check-in day; the city view apartments are never named. Extra person who fits the unit: fine, sheets prepared (by 18:00 on check-in day). Rebooking: same platform before check-in, or keep the booking and pay the change in cash on arrival. Proof of stay: yes, owner sends it. Bags after checkout: the bag storage hallway. Trash before checkout: yes, to the 4 bins. No travel insurance, no city tour now. Kept with the owner: extensions, room photos, broken items. |
| Returning guest and cleaning (25 Nov) | "Good to hear from you again. How can I help?" only when the guest's newest message is a bare greeting AND it is a new visit: an earlier stay ended more than 1 day before this stay's check-in. Decided in code (`stayRules.js` `isReturningGuest`), sent as a guest-context line; previous stay notes alone no longer trigger it. Back-to-back bookings (same guest name, same unit, next one starting on the checkout day; see Rule A below) are one stay (`guestLookup.js` `stayChain`), so a form for an earlier booking still finds the current one; Check-in / Checkout then cover the whole stay. A request for someone to come and clean during the stay gets the paid cleaning service reply with the link. A reply that leaks the model's reasoning or holds two answers is never sent: Claude is called once more, and if that leaks too, nothing goes to the guest and the owner gets the guest's message (WhatsApp + push). |
| Rule A and Rule B (25 Nov) | Rule A: back-to-back bookings in the same unit under the same name are ONE stay (no separate cleaning fee, no cleaning between them); a stay only ends with a checkout and a new check-in that is not on the same day, so a 1-day gap is a new stay (`guestLookup.js` `stayChain`, gap 0). The bot's chat history covers the whole stay (up to 300 messages / 40,000 characters) and no longer restarts at a booking that continues into an extension (`stayContext.js` `stayBoundaryMs`); the post-checkout summary is written once, after the real final checkout, with the form found on any booking of the stay (`summarizer.js`, a "continues" marker for the others). Rule B (`policies.longStay`, replaces the free change every 7 nights): nights are counted over the whole stay; 5 nights or less: the paid cleaning reply (towels: not included); more than 5 nights: "Sure, we'll check and arrange it for you." + alert, never a refusal or a price. Escalation alerts carry the whole stay and its length ("Stay 1 Nov to 6 Dec, 35 nights; next arrival in 7-2: ...", before the guest's text; the push says "Guest needs help (stay 1 Nov to 6 Dec, 35 nights)"). |
| Alert levels (13 Dec) | `urgentWait.js` (all texts, word for word from the owner), state in `whatsapp_urgent_waits/{phone}`. Level 1, the guest can fix it: up to 2 different steps as "we", no word about the host and NO alert: sign out and in with the new booking, name exactly as on the reservation, refresh (code or QR), follow the photos, do not press the round button on the handle, the right door, no QR screenshot. Level 2, it can wait (TV, WiFi, cleaning, towels, something broken, a page problem when they are not at the door): one normal alert. Level 3, a real emergency (the steps did not help, a dead lock, flooding, security, the QR code not updated while a guest needs it): one handover ("I'm a virtual assistant...") and an urgent alert, also during the quiet time after the host writes (the guest gets the message when it ends). Then at most 3 updates, one per 20 minutes, the first with the bag storage for a guest with luggage, then nothing more. "Are you the host / a bot / who are you?" is answered honestly once; outside a problem the host then gets a normal alert. Never a reason why something does not work, never the same sentence twice in 12 hours. An early arrival before 15:00 that nobody told the room is ready is not urgent. |
| Shartava doors (13 Dec) | `policies.access.facts`. Entrance 3 on the left side is not ours. Right side, left corner (Clean House side): glass door with a smart lock, the 0- rooms, code 13 24 13# (the bag storage door and code). Right side, right corner: black door, the 6-/7- apartments, opened with the QR code. Round button on the handle = fingerprint reader: it shows an error or a red keypad. The code decides by the room number which door message a guest gets; a 6-/7- guest never gets the glass door's code this way. |
| Three chats (13 Dec) | Code guards in `replyGuards.js`: the holding sentence is "I'll check and get back to you." / „შევამოწმებ და მოგწერთ.“ in every scenario and in code (never "shortly" or "soon" in any holding sentence), at most once per open topic (since the host last wrote, 3 hours, else nothing is sent); "thanks", "ok" or a thumbs up after a bot or host message get no reply; never two holding sentences, a greeting with a holding sentence, or a holding sentence next to another fixed reply in one message, no "how can I help" when the guest said what they need; from 23:00 to 09:00 a non-urgent holding sentence becomes "We'll get back to you during the day." / „დღის განმავლობაში მოგწერთ.“; a video with unclear words gets "What did you notice? Please describe it in a message so we can help." + a normal alert, never silence; the reply must be English or Georgian as the guest's newest message decides (one retry, then blocked and the owner is told). Prompt: small supplies (broom, towels, toilet paper, dishwashing liquid, similar) get "Sure, we'll bring it as soon as our cleaner is available." + a normal alert; "checking out today / packing / thank you for everything" gets "Thank you for staying with us. Have a safe trip, we hope to see you again." One extra night ("next night", "one more night", "tomorrow too") in `extension.js`: no 2-night minimum; free: the Booking.com regular price minus 15% in cash, "You can leave the amount in the apartment. We'll confirm with you.", the owner is told (cash left in the apartment); taken or closed: "Sorry, that night is already taken." + a normal alert. Checked in code when the model asks for a date instead. The bot never creates a reservation. |

The prompt test (`knowledgeBase.test.js`) lists each of these changes word for word; undoing them gives back the original prompt exactly.
