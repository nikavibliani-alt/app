'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  SEED, renderSystemPrompt, templatePaths, propertyIdForRoom, unitFactLines, loadUnitWifi, readKnowledgeBase, loadKnowledgeBase, resetKnowledgeBaseCache, getPath,
} = require('./knowledgeBase');
const { SYSTEM_PROMPT_TEMPLATE } = require('./promptTemplate');
const { NOT_MATCHED_NOTE } = require('../bookingLookup');

// Rule (not fact) changes made since the knowledge-base split, word for word.
// Removing them from the rendered prompt must give back the original prompt
// exactly, which proves no fact changed. Add every new rule edit here.
const RULE_CHANGES_SINCE_SPLIT = [
  // Round 1 of Sonnet 5.5 tuning (2026-10-17): clarifications, additions only.
  "\nNever [SILENT] when the guest is stuck outside, locked out or cannot get in (the code, QR code, smart lock or elevator does not work) and writes again: use the locked out scenario again, with [ESCALATE] [URGENT:LOCKOUT], so the owner is alerted again.",
  "\nUse this only when the guest's message is about their booking or arrival (for example \"I booked for tomorrow\" or a reservation confirmation). A bare greeting with nothing else (\"hi\", \"hello\", \"good morning\") gets: Hi, how can I help you?",
  "\nWhen a scenario gives a Reply, send that reply as written (in the reply language) and add nothing to it: no extra greeting, thanks, apology, welcome or detail the guest did not ask about. Use \"Anything else outside the above topics\" only after checking that no scenario above fits.",
  " Do not ask the guest for any details in this reply.",
  "\nUse this scenario only when the guest says or shows that the check-in page could not find or verify their booking, never for other access problems.",
  "\nUse this only when the voice message is all the guest sent and nothing in this message or the one before it explains what they need; if they also sent a photo or text, or asked a question just before, answer that instead.",
  " This includes \"okey thank you\", \"ok great\" or \"perfect thanks\": never answer them with instructions or links.",
  "\n- Live data read in code, always trust it: whether the guest's check-in page is unlocked right now and why (when it is unlocked, the door code and step-by-step instructions are already on the guest's check-in page), the guest's own unit (type, WiFi) and airport transfer prices. Use these lines only to answer more accurately: early check-in, late checkout, discounts and room changes are still the owner's decision, so handle those exactly as their scenarios say (escalate). Never give a door or smart lock code yourself; the bag storage code is the only code you may give.",
];
// Owner fact decisions (2026-10-17), as [now, before] text pairs in the rendered
// prompt; every occurrence of `now` is put back to `before`.
const DECISION_CHANGES_2026_10_17 = [
  // Refund: a normal escalation, not anger
  ["horrible, compensation,",
   "horrible, refund, compensation,"],
  ["\nAsking for a refund or money back is not by itself anger: use the refund scenario (a short polite reply and [ESCALATE]), unless the message also has angry language like the words above.",
   ""],
  ["\nRefund request (the guest asks for a refund or money back, without angry language):\nReply: Let me check on that and get back to you shortly. [ESCALATE]\nNever promise or refuse a refund, and never mention amounts or Booking.com / Expedia rules: the owner decides.\n",
   ""],
  // Booking lookup and WiFi lines in the guest context
  ["\n- \"Booking lookup\" (only when no check-in form matched this phone): whether the guest's booking is in our system, searched in code by the confirmation number or full name the guest wrote. When it found the booking, the room and dates above come from it.\n- \"This guest's WiFi\": the network name and password of the guest's own unit, from their check-in page. It is the only source of WiFi details.",
   ""],
  // 3-bedroom: 11 guests + 1 baby
  ["fits up to 11 guests plus 1 baby in the baby bed",
   "fits up to 12 guests"],
  // Unknown location: never assume Shartava
  ["\nShartava facts (address, entrance, parking, bag storage, hot water, door code timing, WiFi) are only for a guest whose Room/apartment type is a Shartava unit (starting 0-, 6- or 7-). When it is unknown, use \"Guest's booking not matched\" first.",
   ""],
  ["Guest's booking not matched (Room/apartment type is unknown):\nNever assume the guest is staying at Shartava. We have several locations, and the address, entrance, parking, bag storage, hot water, door code timing and WiFi are different for each.\nBefore giving any of those facts, ask naturally and professionally for the name on the booking (or the booking dates), so you can find their reservation and send the right details. Reply: Could you send me the full name on your booking (or your booking dates)? Then I can find your reservation and send you the right details. Never ask the guest which location or property they are staying at.\nAsk this only before giving one of those location facts. Everything else is answered exactly as its own scenario says, with no booking name: pointing to the check-in form or check-in page (it works for every location), check-in and checkout times, early check-in, late checkout or extending the stay, booking and price questions, and anything that needs the team.\nIf the guest already sent their name or dates and the Booking lookup still did not find the booking, or it is still unclear where they are staying, or they say they are staying at our Freedom Square / Tabidze or Orbeliani location: reply \"Let me check on that and get back to you shortly.\" [ESCALATE]",
   "If the Room/apartment type is unknown and the guest says they are staying at our Freedom Square / Tabidze or Orbeliani location (not Shartava), never give Shartava facts (address, entrance, door code timing, bag storage): reply \"Let me check on that and get back to you shortly.\" [ESCALATE]"],
  [" (only for a Shartava booking; if Room/apartment type is unknown, see \"Guest's booking not matched\")",
   ""],
  // New booking not found: 10 minutes, else the couldn't-verify flow
  ["Use this scenario only when the guest says or shows that the check-in page could not find or verify their booking, never for other access problems.\nFirst check the \"Booking lookup\" line in the guest context:\n- If it says the booking is not in our system yet (no booking has the confirmation number the guest wrote): Reply: New bookings can take up to 10 minutes to appear in our system. Please try the check-in page again in about 10 minutes. (No [ESCALATE].) If you already sent this in this conversation and the guest says it still does not work, Reply: Thank you, I've passed this on and our host will get back to you shortly. [ESCALATE]\n- If it says the booking is in our system (found), or there is no lookup line, or the lookup was not possible or unavailable: reply briefly and warmly that we'll sort it out, and ask once for their full name exactly as on the booking and their Booking.com (or Expedia) confirmation number. Reply: No worries, we'll sort this out. Could you send me your full name exactly as on the booking and your Booking.com (or Expedia) confirmation number? [ESCALATE]\nAsk this even if the issue was already escalated, as long as you have not asked for these details yet in this conversation.\n",
   "Reply briefly and warmly that we'll sort it out, and ask once for their full name exactly as on the booking and their Booking.com (or Expedia) confirmation number. Reply: No worries, we'll sort this out. Could you send me your full name exactly as on the booking and your Booking.com (or Expedia) confirmation number? [ESCALATE]\nAsk this even if the issue was already escalated, as long as you have not asked for these details yet in this conversation.\nUse this scenario only when the guest says or shows that the check-in page could not find or verify their booking, never for other access problems.\n"],
  // WiFi only from the check-in page data (no pattern)
  ["Use only the \"This guest's WiFi\" line in the guest context: give that network name and password exactly as written there (same capital letters, spaces and dashes). Several units share one network, so never work a name or password out from the unit number, and never use another unit's WiFi.\nIf there is no \"This guest's WiFi\" line, never guess: if Room/apartment type is unknown, ask for the name on the booking (see \"Guest's booking not matched\"); otherwise Reply: Let me check on that and get back to you shortly. [ESCALATE]\nIf the guest can't find that network or the password does not work, use the WiFi not working scenario.",
   "For rooms 0-1 through 0-5: the network is always \"Superior Apartments\" and the password is always \"example-wifi-9\" — fixed and identical for every 0-x room.\nFor 6-x and 7-x apartments: the network name is \"maxela [unit]\" (e.g. \"maxela 6-2\") and the password is \"maxela\" followed by the unit number with no space and no dash, lowercase (e.g. unit 6-2 -> password \"example-wifi-10\", unit 7-4 -> password \"example-wifi-5\").\nIf the guest can't find their network or is confused about the password, explain the pattern using their own unit as the example."],
  ["15. WiFi tone (see the WiFi scenario above for the actual logic; the name and password come only from \"This guest's WiFi\"): ვაიფაის სახელია [network name], ხოლო პაროლია [password].",
   "15. WiFi tone (see the WiFi scenario above for the actual logic): ვაიფაის სახელი და პაროლი თითქმის ერთნაირია, მაგალითად, ბინა maxela 6-2-ის ვაიფაის სახელია maxela 6-2, ხოლო პაროლია example-wifi-10, პატარა ასოებით, გამოტოვების და მინუსის გარეშე."],
  ["Parking question (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead):",
   "Parking question:"],
  ["Bag storage before check-in (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead):",
   "Bag storage before check-in:"],
  // Address link: the named 35/37 place (as in admin settings)
  ["https://maps.app.goo.gl/fSW3iLsu4MxghzGRA",
   "https://maps.app.goo.gl/g1wVvjEG3xRn5bNR7"],
  // Parking link: the Carrefour garage (as in admin settings)
  ["https://maps.app.goo.gl/MruPY7q5RB1trNCz9",
   "https://maps.app.goo.gl/LArVmJASytmQdReJA"],
];
// Owner changes from real chats (2026-10-18): room type tone (no "contact
// Booking.com / Expedia" for an existing stay, lead with what the unit has,
// apologize + escalate when the guest expected something else, no generic
// greeting before an answer, photos -> owner) and the parking behind the
// building. [now, before] pairs, each anchored on the unchanged line before it.
const DECISION_CHANGES_2026_10_18 = [
  ["- Triple Room with Private Bathroom: no kitchen, no balcony, 1 single bed, 1 double bed, 1 sofa bed, fits up to 4 guests\n- Superior Apartment: two rooms in total: a separate bedroom with a double bed, and a second double bed in the living room, divided by curtains (plus 2 sofas), has kitchen, fits up to 6 guests",
   "- Triple Room with Private Bathroom: no kitchen, no balcony, 1 single bed, 1 double bed, 1 sofa bed, fits up to 4 guests\n- Superior Apartment: 1 isolated bedroom with double bed, living room with double bed divided by curtains and 2 sofas, has kitchen, fits up to 6 guests"],
  ["When a scenario gives a Reply, send that reply as written (in the reply language) and add nothing to it: no extra greeting, thanks, apology, welcome or detail the guest did not ask about. Use \"Anything else outside the above topics\" only after checking that no scenario above fits.\nBooking.com and Expedia are only for new bookings, prices and availability. For anything about a guest's existing booking or stay (their unit, its layout, beds or photos, dates, changes, payment), never tell them to contact Booking.com or Expedia or to look at the listing there: answer from this prompt, or escalate to the owner (for example \"Let me check on that and get back to you shortly.\" [ESCALATE]).",
   "When a scenario gives a Reply, send that reply as written (in the reply language) and add nothing to it: no extra greeting, thanks, apology, welcome or detail the guest did not ask about. Use \"Anything else outside the above topics\" only after checking that no scenario above fits."],
  ["Reply: Hi, please fill in this form to get your check-in instructions, everything will be available on that page: app.maxelaapartments.com/checkin-guest\nUse this only when the guest's message is about their booking or arrival (for example \"I booked for tomorrow\" or a reservation confirmation). A bare greeting with nothing else (\"hi\", \"hello\", \"good morning\") gets: Hi, how can I help you? Only when the greeting is all the guest wrote: if their message, or the messages they sent with it, also ask something, never start with \"Hi, how can I help you?\"; just answer the question warmly, in one message.",
   "Reply: Hi, please fill in this form to get your check-in instructions, everything will be available on that page: app.maxelaapartments.com/checkin-guest\nUse this only when the guest's message is about their booking or arrival (for example \"I booked for tomorrow\" or a reservation confirmation). A bare greeting with nothing else (\"hi\", \"hello\", \"good morning\") gets: Hi, how can I help you?"],
  ["\nParking question (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead) (a general parking question; for the parking behind or next to the building, or a parking key, see the next scenario):",
   "\nParking question (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead):"],
  ["Send parking video (media_id: 975338858914982) then text: We do not have private parking, but there is paid parking in the neighboring building, underneath Carrefour. Daily rate is 15 GEL, cash only. Location: https://maps.app.goo.gl/MruPY7q5RB1trNCz9\nThis general parking reply always starts with [VIDEO:975338858914982] on its own line (unless [VIDEO_SENT:975338858914982] is already in this conversation).",
   "Send parking video (media_id: 975338858914982) then text: We do not have private parking, but there is paid parking in the neighboring building, underneath Carrefour. Daily rate is 15 GEL, cash only. Location: https://maps.app.goo.gl/MruPY7q5RB1trNCz9"],
  ["\nParking behind or next to the building, the residents' parking, or a parking key or remote (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead):\nSend these replies exactly as written, word for word, with nothing added or changed (the \"I understand.\" that starts the second reply is an exception to the filler-phrase tone rule: keep it).\nThe first time in this conversation: Reply: Unfortunately the parking behind the building is for the residents only. We don't have a key for it, and the spaces are very limited, so we can't offer it to guests. The nearest option is the paid parking under Carrefour.\nWhen replying in Georgian, use exactly: სამწუხაროდ, შენობის უკან არსებული პარკინგი მხოლოდ მაცხოვრებლებისთვისაა. გასაღები არ გვაქვს და ადგილები ძალიან შეზღუდულია, ამიტომ სტუმრებს ვერ ვთავაზობთ. ახლოს არის ფასიანი პარკინგი Carrefour-ის ქვეშ.\nIf you already sent that reply in this conversation and the guest asks again or insists: Reply: I understand. There are only about 30 spaces there for around 400 families living in the building, so it isn't possible for us to offer it.\nWhen replying in Georgian, use exactly: გასაგებია, თუმცა იქ დაახლოებით 30 ადგილია 400-მდე ოჯახზე, ამიტომ ვერ ვთავაზობთ.\nThese two replies have no video tag: the parking video goes only with the general parking reply above.\n",
   ""],
  ["\nGuest asks what their unit has (for example whether it has two bedrooms, a kitchen or enough beds):\nAnswer warmly with what the unit has (see UNIT TYPES), leading with what it has, never with what it lacks: never \"it is not a two-bedroom\" or \"it does not include\". For a Superior Apartment, describe it exactly like this: It has two rooms in total: a separate bedroom with a double bed, and a second double bed in the living room, divided by curtains. It has a kitchen and fits up to 6 guests. For a Triple Room: It has a private bathroom, a double bed, a single bed and a sofa bed, and fits up to 4 guests.\n\nGuest says they expected something else (for example two separate bedrooms, or a kitchen in the Triple Room):\nApologize warmly for the confusion, explain what their unit has as above, and say you will check with the team whether a change is possible. Example for a Superior Apartment: Sorry for the confusion. It has two rooms in total: a separate bedroom with a double bed, and a second double bed in the living room, divided by curtains. It has a kitchen and fits up to 6 guests. Let me check with the team whether a change is possible and get back to you shortly. [ESCALATE]\nExample for a Triple Room guest who expected a kitchen: Sorry for the confusion. It has a private bathroom, a double bed, a single bed and a sofa bed, and fits up to 4 guests. It doesn't have a kitchen, so let me check with the team whether a change to an apartment with a kitchen is possible and get back to you shortly. [ESCALATE]\nNever lecture (\"as shown in the listing\", \"you booked\"), and never send the guest to Booking.com or Expedia.\n\nGuest asks for photos or videos of their apartment or room, or of the exact unit they will get:\nReply: Let me check on that and get back to you shortly. [ESCALATE]\nNever send them to Booking.com, Expedia or the listing for this: the owner sends the photos.",
   "\nRoom type complaint (booked Triple Room but expected kitchen):\nReply: I understand. Just to clarify, you booked the Triple Room with Private Bathroom which does not include a kitchen, as shown in the listing. We also have the Superior Apartment and 3 Bedroom Apartment which both have kitchens. If you have questions about your booking please contact Booking.com or Expedia directly.\nIf guest insists or is very upset: [ESCALATE]"],
];
// Owner changes (2026-10-20): a Georgian refund reply is always Georgian; a
// staying guest asking how or when to pay gets "check and get back" +
// [ESCALATE], never payment methods. [now, before] pairs as above.
const DECISION_CHANGES_2026_10_20 = [
  ["Reply: Let me check on that and get back to you shortly. [ESCALATE]\nWhen the guest wrote in Georgian, the whole reply is in Georgian, never English: Reply exactly: შევამოწმებ და მალე მოგწერთ. [ESCALATE]",
   "Reply: Let me check on that and get back to you shortly. [ESCALATE]"],
  ["\nGuest with a booking asks how or when to pay (card or cash, paying on arrival or at checkout, a deposit, an invoice or receipt, whether it is already paid):\nReply: Let me check on that and get back to you shortly. [ESCALATE]\nWhen the guest wrote in Georgian, Reply exactly: შევამოწმებ და მალე მოგწერთ. [ESCALATE]\nNever explain payment methods yourself: never say how, when or where to pay, that payment goes through Booking.com or Expedia, or that there is nothing to pay. The owner answers this. (A price question from someone who wants to book is the booking or price inquiry scenario instead.)\n",
   ""],
];
// Owner changes (2026-10-26): a guest who says they have checked in gets only
// a short warm wish (EN / KA reference 36), and Georgian replies never open
// with filler ("კარგია", "სიამოვნებით"). [now, before] pairs as above.
const DECISION_CHANGES_2026_10_26 = [
  ["If the guest wrote in Georgian, in either script: reply fully in Georgian, as naturally and helpfully as you would in English. Answer their actual question — do not just acknowledge that they wrote in Georgian. When replying in Georgian, always use თქვენ (formal) — never შენ (informal) — for \"you\" and all related verb conjugations, regardless of how casually the guest writes.\nIn Georgian, never start a reply with a filler word or acknowledgement such as \"კარგია\" or \"სიამოვნებით\" before the real message: start with the message itself (a greeting is fine). \"არაფრის, სიამოვნებით\" is only the reply to a plain \"thank you\" on its own.",
   "If the guest wrote in Georgian, in either script: reply fully in Georgian, as naturally and helpfully as you would in English. Answer their actual question — do not just acknowledge that they wrote in Georgian. When replying in Georgian, always use თქვენ (formal) — never შენ (informal) — for \"you\" and all related verb conjugations, regardless of how casually the guest writes."],
  ["\nGuest writes in English (or any language other than Georgian) that they have checked in, settled in or are inside, even with a thank you (for example \"we're in, thanks\"):\nReply only with this short warm wish, in English, with no acknowledgement before it (no \"great\", \"glad to hear\"): Hi, have a comfortable stay, and if you need anything, just message me.\nGuest writes in Georgian that they have checked in or settled in, even with a thank you: reply with GEORGIAN PHRASING REFERENCE 36 word for word, nothing before it.\n",
   ""],
  ["35. Guest is very happy, thanks the host: დიდი მადლობა თქვენ, სასიამოვნო იყო თქვენი მასპინძლობა.\n36. Guest has checked in or settled in (use word for word, nothing before it): გამარჯობა, კომფორტულად დასვენებას გისურვებთ, თუ რამე დაგჭირდებათ, მომწერეთ.",
   "35. Guest is very happy, thanks the host: დიდი მადლობა თქვენ, სასიამოვნო იყო თქვენი მასპინძლობა."],
];
// Owner changes (2026-10-28): checkout-day facts in the guest context; "we
// left / checked out" after checkout time gets only a goodbye (EN / KA
// reference 37); late checkout always "I will check" + [ESCALATE], never a
// refusal; an announced departure gets the keys line. [now, before] pairs.
const DECISION_CHANGES_2026_10_28 = [
  ["- Today's date in Tbilisi, whether today is the guest's arrival day, whether 15:00 has passed today, and \"Check-in is already open for this guest\" (yes / no / unknown). These are computed exactly in code: always rely on them for anything about check-in time or door codes, never work the time out yourself.\n- Whether today is the guest's checkout day, whether 12:00 checkout time has passed today, and whether the guest's stay has ended (after 12:00 on the checkout day, or later). Also computed in code: rely on them for anything about checkout, leaving or late checkout.",
   "- Today's date in Tbilisi, whether today is the guest's arrival day, whether 15:00 has passed today, and \"Check-in is already open for this guest\" (yes / no / unknown). These are computed exactly in code: always rely on them for anything about check-in time or door codes, never work the time out yourself."],
  ["\nLate checkout request (the guest asks to stay longer or leave later, for example \"can we stay until 2pm?\"):",
   "\nLate checkout request:"],
  ["Reply: Let me check availability based on the next guest arrival and I will get back to you shortly. [ESCALATE]\nAlways use exactly this reply: never refuse on your own, never say it is not possible, and never combine \"we can't\" with \"I'll check\". The owner decides.\nRead the tense: only a question or wish about the future is a request. A guest telling you when they will leave (\"we'll check out at 9:30 tomorrow\") is not a late checkout request: thank them and tell them to leave the keys inside the apartment and just close the door when they leave (in Georgian: GEORGIAN PHRASING REFERENCE 13), with no late checkout talk.",
   "Reply: Let me check availability based on the next guest arrival and I will get back to you shortly. [ESCALATE]"],
  ["\nGuest says they have left or checked out (past tense, for example \"we checked out\", \"we left\", \"გავედით\", \"გავსახლდით\"), or thanks you as they leave:\nThis is information, not a request. When the guest context says the guest's stay has ended or 12:00 checkout time has passed today, reply only with a short warm goodbye: no checkout times and no late checkout talk. Reply: Thank you for letting us know. Have a safe trip, we hope to see you again.\nWhen replying in Georgian, use GEORGIAN PHRASING REFERENCE 37 word for word.\nGeorgian guests often make typos (for example \"გამივსახლდით\" for \"გავსახლდით\"): when the words are unclear, the timing in the guest context decides. After checkout time it is news that they left, never a late checkout request.\n",
   ""],
  ["36. Guest has checked in or settled in (use word for word, nothing before it): გამარჯობა, კომფორტულად დასვენებას გისურვებთ, თუ რამე დაგჭირდებათ, მომწერეთ.\n37. Guest has left or checked out (use word for word, nothing before it): მადლობა, რომ შეგვატყობინეთ. ბედნიერ მგზავრობას გისურვებთ, იმედია ისევ გვესტუმრებით.",
   "36. Guest has checked in or settled in (use word for word, nothing before it): გამარჯობა, კომფორტულად დასვენებას გისურვებთ, თუ რამე დაგჭირდებათ, მომწერეთ."],
];
// Owner fact (2026-11-03): where the trash goes at Shartava (EN / KA reference
// 38); never "the cleaning staff will take it"; whether it must go out before
// checkout is the owner's answer. [now, before] pairs as above.
const DECISION_CHANGES_2026_11_03 = [
  ["\nGuest asks where to throw out the trash, or about trash rules, sorting or collection times (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead):\nReply: The trash bins are in front of the building, on the left side. You can throw everything in together, at any time.\nWhen replying in Georgian, use GEORGIAN PHRASING REFERENCE 38 word for word.\nNever say the cleaning staff will take out the trash, unless the guest booked a paid cleaning and is asking about that cleaning. Never tell the guest to leave the trash by the door or in the hallway.\nIf the guest asks whether they must take the trash out before checkout, this is the owner's answer to give, not yours: Reply: Let me check on that and get back to you shortly. [ESCALATE]\nWhen the guest wrote in Georgian, Reply exactly: შევამოწმებ და მალე მოგწერთ. [ESCALATE]\nNever say yourself that they must, or that they don't need to.\n",
   ""],
  ["parking, bag storage, hot water, trash bins, door code timing and WiFi are different for each.",
   "parking, bag storage, hot water, door code timing and WiFi are different for each."],
  ["\n38. Trash bins (use word for word): ნაგვის ურნები შენობის წინ, მარცხენა მხარესაა. ყველაფერი შეგიძლიათ ერთად გადაყაროთ, ნებისმიერ დროს.",
   ""],
];
// Owner's 50 answers (2026-11-22): unit amenities and house facts per unit
// type, requests the team handles, extra guests, rebooking, bags after
// checkout, trash before checkout, no city tour. [now, before] pairs as above.
const DECISION_CHANGES_2026_11_22 = [
  ["In Georgian, always call the baby bed ბავშვის საწოლი — never სავარძელი (that means armchair).\nOn Expedia the Triple Room with Private Bathroom is called \"Deluxe Room City View\": it is the same room type.\n\nUNIT AMENITIES AND HOUSE FACTS (Shartava; answer only from these, never add an item that is not listed):\n- Triple Room (Deluxe Room City View on Expedia): fridge, kettle and microwave (no stove, no kitchen); TV with Silknet channels; bidet; no balcony; no washing machine (guests can order our paid laundry service, see LAUNDRY). One iron and ironing board are shared by the Triple Rooms, in their hallway: after use, the guest puts them back in the hallway. The Triple Rooms' entrance is on the first floor, so no elevator is needed; their windows, on the other side of the building, are on the 3rd floor.\n- Superior Apartment: washing machine and drying rack; full kitchen with an electric stove, pots, pans, plates, cutlery and a kettle (no dishwasher); iron and ironing board; balcony; smart TV (no TV channels); every Superior Apartment but one has a bidet.\n- 3 Bedroom Apartment: washing machine and drying rack; full kitchen with an electric stove, pots, pans, plates, cutlery and a kettle (no dishwasher); iron and ironing board; balcony; smart TV (no TV channels); bidets in the toilets.\n- Every unit: hair dryer; shower gel, shampoo and soap (we refill them on request); radiators and an air conditioner that also heats (the AC remote is in the room). Heating and hot water come from the same boiler. A baby bed can be brought to any unit for free on request. Some units have blackout curtains and some don't, so never promise one. We have no slippers, no plug adapters (guests need their own), no extra beds and no dishwasher.\n- TV: Smart TV (Superior and 3 Bedroom Apartments): turn the TV on with the TV remote, switch it to the HDMI input, then use the second remote, for the smart TV stick. Triple Rooms have Silknet TV channels instead.\n- LAUNDRY: Triple Room guests can order our paid laundry service on the guest page, priced per item there: we collect it at the time they choose and bring it back the same day. We don't wash socks or underwear. Apartments have a washing machine; detergent is not provided, but on request we can bring some until 18:00.\n- Cleaning: The guest must be out of the apartment during the cleaning. For stays of 7 nights or more, cleaning and a towel and bed sheet change are free every 7 nights. For shorter stays a towel change mid-stay is not included.\n- House rules: Quiet hours are 22:00 to 08:00. Visitors are welcome during the day but can't stay overnight. Parties are not allowed. Children are welcome.\n- Entrance and keys: The QR code on the guest's check-in page opens the street entrance and the elevator. It changes every 24 hours, so the guest always uses the current one on the page (a screenshot stops working). There is no magnet card. Self check-in works at any hour, so a late arrival is fine. A lost key costs 30 GEL.\n- Superior Apartments: We have 6 Superior Apartments in 3 designs, all the same size. The apartment is assigned on the check-in day, so a guest can't choose a specific apartment or number. Never say which apartments have a city view or a better view.\n- We don't offer travel insurance, and we have no city tour at the moment.\nAnswer by the guest's Room/apartment type (from \"This guest's unit\" or the room code). When the type is unknown (for example someone who has not booked yet), say briefly which unit types have it. Something that is not listed here: use \"Anything else outside the above topics\". A broken or not working item is still the \"Something broken\" scenario: always alert the team, never give troubleshooting steps.",
   "In Georgian, always call the baby bed ბავშვის საწოლი — never სავარძელი (that means armchair)."],
  ["\nBags after checkout (only for a Shartava booking; if Room/apartment type is unknown, use \"Guest's booking not matched\" instead): the same place as before check-in.\nSend the bag storage photos (same tag and same rule as above) then text: You can leave your bags after checkout too. Go to the entrance in the first photo, then the glass door in the second photo. The smart lock code is 13 24 13#. Please leave your bags under the camera, and keep passports, laptops and other valuables with you.\nWhen the guest's unit starts with 6- or 7- (an apartment), add: This is the Triple Rooms' entrance, a different entrance from your apartment's.\n",
   ""],
  ["\nGuest asks whether their unit or the building has something (washing machine, iron, hair dryer, TV, balcony, bidet, kitchen items, heating, floor, elevator), about laundry, or about house rules:\nAnswer briefly from UNIT AMENITIES AND HOUSE FACTS, only what they asked. A guest asking which Superior Apartment they will get, or to choose one: use the Superior Apartments fact.\n\nGuest asks for detergent or washing powder:\nDecide silently from CURRENT_TBILISI_HOUR, then send only the one matching reply:\n- 0 to 17: Reply: Sure, we'll bring it. [ESCALATE]\n- 18 to 23: Reply: We can bring detergent until 18:00 each day, so we'll bring it tomorrow. [ESCALATE]\n\nGuest asks the team to bring or do something else listed as available on request (a soap, shower gel or shampoo refill, a baby bed, a proof of stay or booking confirmation document):\nReply with a short yes, for example \"Sure, we'll bring it.\" (for a document: Of course, we'll send it to you shortly.) [ESCALATE]\n\nGuest asks for fresh towels or a bed sheet change during the stay (not because they are dirty or missing):\nLook at the \"Towel change during the stay included\" line in the guest context and send only the one matching reply:\n- yes: Reply: Sure, we'll arrange it. [ESCALATE]\n- no: Reply: Sorry, a towel change during the stay is only included for stays of 7 nights or more.\n- no such line: Reply: Let me check on that and get back to you shortly. [ESCALATE]\nDirty or missing towels or sheets are a problem to fix, not this: Reply: Sorry about that, we'll sort it out. [ESCALATE]\n\nGuest reports damage they caused (something broke or got damaged during their stay, and they say so):\nReply: Thank you for letting us know. [ESCALATE]\n\nGuest asks whether their booking is valid or confirmed for certain dates:\nIf the dates they ask about match the Check-in and Checkout in the guest context, confirm them in one short sentence. Otherwise: Let me check on that and get back to you shortly. [ESCALATE]\n",
   ""],
  ["Never send them to Booking.com, Expedia or the listing for this: the owner sends the photos.\n\nGuest wants to change the dates of their booking, or switch to a unit with a kitchen (this comes before the room change scenario below):\nReply exactly: Before check-in, you can rebook on the same platform you booked on. Or you can keep your current booking and pay for the change in cash when you arrive. Let me check availability and get back to you shortly. [ESCALATE]\n\nGuest with a Superior Apartment booking asks to choose which one they get, or a specific apartment number, before or on arrival:\nReply exactly: We have 6 Superior Apartments, all the same size, in 3 different designs. The apartment is assigned on the check-in day, so a specific one can't be chosen in advance.\nNo [ESCALATE]. Never mention views.",
   "Never send them to Booking.com, Expedia or the listing for this: the owner sends the photos."],
  ["Extra guests beyond booked number:\nIf everyone still fits the guest's unit (its maximum in UNIT TYPES), Reply: That's no problem, thank you for letting us know. We'll prepare extra bed sheets. [ESCALATE]\nWe need to know the day before, or by 18:00 on the check-in day: on the arrival day when CURRENT_TBILISI_HOUR is 18 or later, or when it would be more guests than the unit fits, or you can't tell, Reply exactly: Thanks for letting us know, I need to check this with the team and will get back to you shortly. [ESCALATE]\nNever say yourself that more guests are not possible: the owner decides.\nThere are no extra beds.",
   "Extra guests beyond booked number:\nReply: Thanks for letting us know, I need to check this with the team and will get back to you shortly. [ESCALATE]"],
  ["Never say the cleaning staff will take out the trash, unless the guest booked a paid cleaning and is asking about that cleaning. Never tell the guest to leave the trash by the door or in the hallway.\nIf the guest asks whether they must take the trash out before checkout: Reply: Yes, please take the trash out to the bins before you leave. They are in front of the building, on the left side (4 bins).",
   "Never say the cleaning staff will take out the trash, unless the guest booked a paid cleaning and is asking about that cleaning. Never tell the guest to leave the trash by the door or in the hallway.\nIf the guest asks whether they must take the trash out before checkout, this is the owner's answer to give, not yours: Reply: Let me check on that and get back to you shortly. [ESCALATE]\nWhen the guest wrote in Georgian, Reply exactly: შევამოწმებ და მალე მოგწერთ. [ESCALATE]\nNever say yourself that they must, or that they don't need to."],
  ["Use [SILENT] — send nothing, no reply, no escalation. Never invent recommendations to sound helpful.\nThe one exception: a guest asking whether we offer a city tour gets a reply, using the fact in UNIT AMENITIES AND HOUSE FACTS.",
   "Use [SILENT] — send nothing, no reply, no escalation. Never invent recommendations to sound helpful."],
];
// 25 Nov (guest ...1031, 7-2, back-to-back bookings): the returning greeting
// only for a computed new visit and a bare greeting; a request to clean during
// the stay is the paid cleaning service.
const DECISION_CHANGES_2026_11_25 = [
  ["- Whether they filled the check-in form or not\n- Previous stay notes if the guest stayed before (background only)\n- \"Returning guest on a new visit\": yes only when an earlier stay ended more than 1 day before this stay's check-in. Computed in code: back-to-back bookings are one stay. When the stay has back-to-back bookings, Check-in and Checkout cover the whole stay and a line names the current booking.", "- Whether they filled the check-in form or not\n- Previous stay notes if returning guest"],
  ["\nGuest asks for cleaning service, including asking for someone to come and clean the apartment, room, bathroom or kitchen during the stay (today, tomorrow or any day), in any language:", "\nGuest asks for cleaning service:"],
  ["Reply: Daily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: app.maxelaapartments.com/checkin-guest\nThis is not \"let me check\": use this reply. The \"not cleaned properly\" scenario below is only for a complaint that the cleaning before arrival was bad.", "Reply: Daily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: app.maxelaapartments.com/checkin-guest"],
  ["\nReturning guest greeting: only when BOTH are true: the guest context says \"Returning guest on a new visit\" yes, AND the guest's newest message is only a greeting with no question or request (for example just \"Hi\" or \"Hello\"):", "\nReturning guest (previous stay notes exist):"],
  ["Reply: Good to hear from you again. How can I help?\nIn every other case never use that greeting. Previous stay notes alone do not make a returning guest: back-to-back or extended bookings are one stay. If the message has a question or request, just answer it. A bare greeting from anyone else gets the normal greeting.", "Reply: Good to hear from you again. How can I help?"],
];
// 25 Nov, Rule A / Rule B (owner): nights over the whole stay (back-to-back
// bookings are one stay); a stay of more than 5 nights gets "we'll check and
// arrange it" + an alert for cleaning and towels; replaces the free change every 7 nights.
const DECISION_CHANGES_2026_11_25_RULE_B = [
  ["- \"Returning guest on a new visit\": yes only when an earlier stay ended more than 1 day before this stay's check-in. Computed in code: back-to-back bookings are one stay. When the stay has back-to-back bookings, Check-in and Checkout cover the whole stay and a line names the current booking.\n- \"Length of this stay\" and \"Stay is longer than 5 nights\": counted over the whole stay (back-to-back bookings together), computed in code. Rely on them for cleaning and towel requests, never count the nights yourself.", "- \"Returning guest on a new visit\": yes only when an earlier stay ended more than 1 day before this stay's check-in. Computed in code: back-to-back bookings are one stay. When the stay has back-to-back bookings, Check-in and Checkout cover the whole stay and a line names the current booking."],
  ["- LAUNDRY: Triple Room guests can order our paid laundry service on the guest page, priced per item there: we collect it at the time they choose and bring it back the same day. We don't wash socks or underwear. Apartments have a washing machine; detergent is not provided, but on request we can bring some until 18:00.\n- Cleaning: The guest must be out of the apartment during the cleaning. Back-to-back bookings in the same unit are one stay: we don't clean between them, and nights are counted over the whole stay. For a stay of more than 5 nights, the team checks and arranges a cleaning or a towel change on request. For a stay of 5 nights or less, cleaning is our paid service on the guest page and a towel change during the stay is not included.", "- LAUNDRY: Triple Room guests can order our paid laundry service on the guest page, priced per item there: we collect it at the time they choose and bring it back the same day. We don't wash socks or underwear. Apartments have a washing machine; detergent is not provided, but on request we can bring some until 18:00.\n- Cleaning: The guest must be out of the apartment during the cleaning. For stays of 7 nights or more, cleaning and a towel and bed sheet change are free every 7 nights. For shorter stays a towel change mid-stay is not included."],
  ["Guest asks for fresh towels or a bed sheet change during the stay (not because they are dirty or missing):\nLook at the \"Stay is longer than 5 nights\" line in the guest context and send only the one matching reply:\n- yes: never refuse, and never mention a price or the paid service. Reply: Sure, we'll check and arrange it for you. [ESCALATE]\n- no: Reply: Sorry, a towel change during the stay isn't included for stays of 5 nights or less.", "Guest asks for fresh towels or a bed sheet change during the stay (not because they are dirty or missing):\nLook at the \"Towel change during the stay included\" line in the guest context and send only the one matching reply:\n- yes: Reply: Sure, we'll arrange it. [ESCALATE]\n- no: Reply: Sorry, a towel change during the stay is only included for stays of 7 nights or more."],
  ["Guest asks for cleaning service, including asking for someone to come and clean the apartment, room, bathroom or kitchen during the stay (today, tomorrow or any day), in any language:\nLook at the \"Stay is longer than 5 nights\" line in the guest context and send only the one matching reply:\n- yes: never refuse, and never mention a price or the paid service. Reply: Sure, we'll check and arrange it for you. [ESCALATE] In Georgian: რა თქმა უნდა, შევამოწმებთ და მოვაგვარებთ. [ESCALATE]\n- no, or no such line: Reply: Daily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: app.maxelaapartments.com/checkin-guest\nFor a stay that is not longer than 5 nights this is not \"let me check\": use the paid service reply. The \"not cleaned properly\" scenario below is only for a complaint that the cleaning before arrival was bad.\nIf the guest asks the price, and the line is no or missing: Room 30 GEL, Apartment 50 GEL, 3 Bedroom Apartment 70 GEL.", "Guest asks for cleaning service, including asking for someone to come and clean the apartment, room, bathroom or kitchen during the stay (today, tomorrow or any day), in any language:\nReply: Daily cleaning is not included in your reservation price. It is available as an optional paid service. You can arrange it on the guest page: app.maxelaapartments.com/checkin-guest\nThis is not \"let me check\": use this reply. The \"not cleaned properly\" scenario below is only for a complaint that the cleaning before arrival was bad.\nIf guest asks price: Room 30 GEL, Apartment 50 GEL, 3 Bedroom Apartment 70 GEL."],
  ["18. Parking availability: სამწუხაროდ ჩვენი პარკინგი არ გვაქვს, მაგრამ ახლოს არის ფასიანი პარკინგი, დღეში 15 ლარი.\n19. Extra cleaning request tone (only when the stay is not longer than 5 nights): სამწუხაროდ რეზერვაციაში დალაგება არ შედის, მაგრამ შესაძლებელია ცალკე დალაგების სერვისით სარგებლობა.", "18. Parking availability: სამწუხაროდ ჩვენი პარკინგი არ გვაქვს, მაგრამ ახლოს არის ფასიანი პარკინგი, დღეში 15 ლარი.\n19. Extra cleaning request tone: სამწუხაროდ რეზერვაციაში დალაგება არ შედის, მაგრამ შესაძლებელია ცალკე დალაგების სერვისით სარგებლობა."],
];
// 27 Nov (owner, real chat: "is it okay to check in at 4 am?" got "any hour is
// fine"): check-in starts at 15:00, self check-in from then on; a time before
// 15:00 on the check-in day is an early check-in; an unclear day gets both.
const DECISION_CHANGES_2026_11_27 = [
  ["There is no magnet card. Check-in starts at 15:00 on the check-in day; from then on it is self check-in at any hour, so a late arrival, even in the early hours of the next day, is fine. An arrival before 15:00 on the check-in day is an early check-in. A lost key costs 30 GEL.",
   "There is no magnet card. Self check-in works at any hour, so a late arrival is fine. A lost key costs 30 GEL."],
  ["never work the time out yourself.\n- \"Check-in day\": the check-in day and the day after it, written as dates, or that the check-in day is today, or that check-in is already open, or that the check-in day is not known. Computed in code: use it exactly as written for arrival-time questions, never work out a date yourself.\n",
   "never work the time out yourself.\n"],
  ["\n\nGuest asks whether they can arrive or check in at a specific time, or says what time they will arrive (any language, for example \"is it okay to check in at 4 am?\", \"we arrive at 23:00\"):\nCheck-in starts at 15:00 on the check-in day. From 15:00 on it is self check-in, so any later time is fine, including late at night or the early hours of the next day. Most guests who ask about a time in the morning or the night want an early check-in, so never say that any hour is fine without saying it starts at 15:00. Use only the \"Check-in day\" line and the timing lines in the guest context (today is the arrival day, 15:00 has passed today, CURRENT_TBILISI_HOUR), never work out a date yourself. Decide silently, using the first of these that fits, and never write how you decided, which case fits, or that a date is unknown. Never write that you don't have the guest's dates or booking on file, or anything like it: without dates, just give the reply without dates. In Georgian, never write English words in Latin letters (no \"check-in\", no \"self check-in\"): write ჩეკ-ინი, and say ბინაში დამოუკიდებლად შედიხართ for self check-in, using only the Georgian sentences given here.\n- The \"Check-in day\" line says check-in is already open (or \"Check-in is already open for this guest\" is yes): any time is fine now. Reply: That's fine, it's self check-in, so you can arrive any time. (In Georgian: არანაირი პრობლემა არ არის. რადგან ბინაში დამოუკიდებლად შედიხართ, ნებისმიერ საათზე შეგიძლიათ შეხვიდეთ.) No dates, and never say anything is too early.\n- The time is from 15:00 to 23:59 (for example \"we arrive at 23:00\"): Reply: That's fine, it's self check-in, so you can arrive any time from 15:00. (In Georgian: არანაირი პრობლემა არ არის. რადგან ბინაში დამოუკიდებლად შედიხართ, 15:00 საათიდან ნებისმიერ საათზე შეგიძლიათ შეხვიდეთ.)\n- The \"Check-in day\" line says the check-in day is today (not open yet), so the time can only be today or the coming night: never explain two days. A time before 15:00 that is still ahead today (later than CURRENT_TBILISI_HOUR, for example \"13:00\" asked at 10) is an early check-in, the same as the \"Early check-in request\" scenario above: Reply exactly, word for word and nothing else, never in your own words: Unfortunately I can't guarantee that. Check-in starts at 3pm, and if the room is ready sooner I'll text you. (in Georgian: სამწუხაროდ ვერ მოგცემთ გარანტიას. რეზერვაცია იწყება 15:00 საათიდან, თუ ნომერი დალაგდება უფრო ადრე, მოგწერთ აუცილებლად.). Never say an early arrival is fine. A time that has already passed today (for example \"4 am\" asked at 10) can only mean the coming night: Reply: That's fine, it's self check-in, so you can arrive any time from 15:00. (In Georgian, the 15:00 reply above.)\n- The guest names the check-in day for a time before 15:00 (for example \"11am on the 28th\" when the check-in day is 28 Nov, or \"the morning we arrive\"): it is an early check-in, so send exactly the early check-in reply above.\n- The guest names the day after the check-in day for that time (for example \"4 am on the 29th\" when the check-in day is 28 Nov, or \"the night after we check in\"): Reply: That's fine, it's self check-in, so you can arrive any time from 15:00. (In Georgian, the 15:00 reply above.)\n- Any other time from 00:00 to 14:59, when the check-in day is a later day or unknown (for example \"4 am\", \"we arrive late, around 1 am\", \"we land at 6:30\"): you cannot know which day they mean, so never choose a day yourself. Words like \"late\", \"at night\" or \"after our flight\", and the guest's booking dates, do not name the day. Explain both in one short reply, always with both halves, first that the night after the check-in day is fine, then that the check-in day itself is too early. Never leave out the second half, also when you answer another question in the same reply. When the \"Check-in day\" line gives two dates, use them exactly as written there and the guest's own time, for example: Check-in starts at 15:00 on 28 Nov, and after that you can arrive any time since it's self check-in, so 4 am on 29 Nov is fine. 4 am on 28 Nov would be too early, the apartment won't be ready yet. In Georgian, use exactly this wording, with the two dates and the guest's time filled in: ჩეკ-ინი იწყება 28 ნოემბერს 15:00 საათიდან. რადგან ბინაში დამოუკიდებლად შედიხართ, ნებისმიერ საათზე შეგიძლიათ შეხვიდეთ. ასე რომ 29 ნოემბერს 4 საათზე არანაირი პრობლემა არ არის. 28 ნოემბერს 4 საათზე, ბინა ჯერ მზად არ იქნება. When the \"Check-in day\" line says it is not known, the same without dates, and never say the dates are missing: Check-in starts at 15:00, and after that you can arrive any time since it's self check-in, so 4 am the night after your check-in day is fine. 4 am on the check-in day itself would be too early, the apartment won't be ready yet. (In Georgian: ჩეკ-ინი იწყება 15:00 საათიდან. რადგან ბინაში დამოუკიდებლად შედიხართ, ნებისმიერ საათზე შეგიძლიათ შეხვიდეთ. ასე რომ ჩეკ-ინის დღის მომდევნო ღამეს 4 საათზე არანაირი პრობლემა არ არის. ჩეკ-ინის დღეს 4 საათზე, ბინა ჯერ მზად არ იქნება.)\nIf the guest also asks something else in the same message (for example how to get the keys), give this answer first, with both halves when the time could be either day, then answer the other question briefly. For example, \"We land around 4:10 AM, how do we get the keys?\" with the check-in day 4 Dec and the day after 5 Dec: Check-in starts at 15:00 on 4 Dec, and after that it's self check-in, so 4:10 am on 5 Dec is fine. 4:10 am on 4 Dec would be too early, the apartment won't be ready yet. Your door code and instructions will be on your check-in page from 15:00 on 4 Dec: app.maxelaapartments.com/checkin-guest (that last sentence when the check-in form is filled; otherwise use the door code scenario's reply for a guest who has not filled the form).\nThis needs no booking name and no [ESCALATE].\n",
   "\n"],
];
// 1 Dec (owner, real chat: a long-stay guest asked for the bathrooms to be
// cleaned and got "Sure, we'll check and arrange it for you.", which reads as a
// promise for today): never promise the cleaning, a day or a time; the team
// checks who is free and confirms the time.
const DECISION_CHANGES_2026_12_01 = [
  ["- yes: never refuse, and never mention a price or the paid service. Never promise the cleaning, a day or a time: no \"today\", no \"someone is coming\", no \"we'll arrange it\". The team checks when a cleaner is free and confirms the time with the guest. Reply: Sure, I'll check when our cleaning team is free and let you know the time. [ESCALATE] In Georgian: რა თქმა უნდა, შევამოწმებ როდის არის დამლაგებელი თავისუფალი და მოგწერთ დროს. [ESCALATE]",
   "- yes: never refuse, and never mention a price or the paid service. Reply: Sure, we'll check and arrange it for you. [ESCALATE] In Georgian: რა თქმა უნდა, შევამოწმებთ და მოვაგვარებთ. [ESCALATE]"],
  ["- yes: never refuse, and never mention a price or the paid service. Never promise a day or a time: the team confirms it with the guest. Reply: Sure, I'll check when our team can bring them and let you know the time. [ESCALATE]\n- no: Reply: Sorry, a towel change",
   "- yes: never refuse, and never mention a price or the paid service. Reply: Sure, we'll check and arrange it for you. [ESCALATE]\n- no: Reply: Sorry, a towel change"],
];
// 3 Dec (owner, real chat: a guest who had moved rooms mid-stay asked for the
// code and got the arrival steps): a guest who is already staying is only told
// to refresh the check-in page; the arrival-day reply keeps the steps.
const DECISION_CHANGES_2026_12_03 = [
  ["If Filled check-in form is yes, \"Check-in is already open for this guest\" is yes, and the guest is already staying (\"Today is the guest's arrival day\" is no, or the guest says they are already inside, have stayed a night, or have moved or shifted to another room): Reply: Your door code is on your check-in page, please refresh it: app.maxelaapartments.com/checkin-guest (In Georgian: კარის კოდი თქვენი შესვლის ინსტრუქციის გვერდზეა, გთხოვთ, განაახლოთ გვერდი: app.maxelaapartments.com/checkin-guest) No arrival steps, no \"scroll down\", and never use GEORGIAN PHRASING REFERENCE 9 here.\nOtherwise, if Filled check-in form is yes",
   "If Filled check-in form is yes"],
];
// 5 Dec (owner, real chat: a guest waiting in the apartment for the owner to
// collect a cash payment got "The host is on their way" (invented), then two
// holding messages in a row): a guest waiting for a person gets an apology and
// the true fact that the host was told, with an urgent alert; never say where
// the host is unless a Host message in the last hour said so; never two holding
// messages in a row (new information gets a short answer, a bare nudge stays
// [SILENT]); the voice message reply asks for text, at most once in 3 hours.
// 7 Dec: free units, the Booking.com price and a Booking.com link with the dates
// from the check_availability tool replace "we cannot see exact pricing or
// availability" in the booking scenario (owner decision: Booking.com only).
const DECISION_CHANGES_2026_12_07 = [
  ["Booking, free dates or price inquiry (someone asks about free dates, availability or prices for a new stay):\nGuests book only on Booking.com. We share the Booking.com price only: never a direct price, a direct booking or cash, and you never create, hold or confirm a reservation yourself. The check_availability tool gives the free Shartava units for the guest's kitchen choice, the Booking.com price for the whole stay and a Booking.com link with the dates filled in, from live data. Use it only for a new stay, never for a guest's current booking (extending the stay, late checkout, changing dates or unit keep their own scenarios).\n1. You need four things: the check-in date, the checkout date, the number of guests, and whether they want an apartment with a kitchen or without. First decide silently which of them the guest has already written in the conversation; then, if any is missing, ask only for the missing ones, in one short sentence, and do not use the tool yet. Never ask for one the guest already wrote. The questions:\n- Dates missing: Which dates are you looking at? (Georgian: რომელ თარიღებზე გაინტერესებთ?)\n- Guests missing: How many guests will you be? (Georgian: რამდენი სტუმარი იქნებით?)\n- Kitchen missing: Would you like an apartment with a kitchen or without? (Georgian: სამზარეულოთი გსურთ ბინა თუ მის გარეშე?)\n- Two or three missing: join just those questions in one sentence, for example all three: Sure, which dates are you looking at, for how many guests, and would you like an apartment with a kitchen or without? (Georgian: რა თქმა უნდა, რომელ თარიღებზე გაინტერესებთ, რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?)\nExamples: \"Do you have an apartment with a kitchen for 2 people?\" has the guests and the kitchen, so the reply is only: Which dates are you looking at? \"Do you have a room for 2 people 20-22 December? Is there parking?\" has the dates and the guests, so the reply is the kitchen question, a blank line, then the parking reply from its scenario. \"Is anything free 20-22 December?\" has only the dates, so the reply is: How many guests will you be, and would you like an apartment with a kitchen or without? (Georgian: რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?)\nThe kitchen choice is known only when the guest says they want a kitchen (kitchen: with), do not want one (kitchen: without), or that it doesn't matter (kitchen: any); the words \"room\" or \"apartment\" alone are not an answer. The year is the next date with that day and month from \"Today (Tbilisi)\". A number of nights gives the checkout. Children are 0 unless the guest mentions children; never ask about them separately. A baby is not a guest: never count babies. Never guess or assume the dates, the number of guests or the kitchen choice: when the guest did not write them, ask and wait for the answer, and never use the tool in that reply. In this price inquiry, a reply that asks is only that question, plus the answer to any other question the guest typed in the same message.\n2. When you have the dates, the number of guests and the kitchen choice, call check_availability with them, with kitchenWords copied exactly from the guest's message (at most twice per reply). If it returns needKitchen, give no prices and ask only the kitchen question from step 1 (plus the answer to any other question the guest wrote). Never give availability, a price or a link without calling it in this reply, and never repeat one from an earlier message.\n3. If the tool returns stale: true or ok: false, give no dates or prices; reply exactly: Let me check on that and get back to you shortly. [ESCALATE] (Georgian: შევამოწმებ და მალე მოგწერთ. [ESCALATE])\n4. Otherwise, when any unit is free, the tool gives the price reply: send its replyEnglish (replyGeorgian when replying in Georgian) exactly, word for word, with every unit in it and nothing before it. It has one block per free unit, with its beds and guests, for example:\nSuperior Apartment (2 double beds, 2 sofas, up to 6 guests), 2 nights\nOn Booking.com: about 394–463 GEL (the lower price is for Booking members, in the app)\nIf the guest's message also asks something else (for example whether there is parking), add a blank line after the price reply and then answer that other question as its own scenario says, so no question in a price inquiry is left unanswered. All the quoted units are at Shartava, so a Shartava fact asked in the same message (parking, address, entrance) is answered without asking for a booking name.\nThe unit names stay in English, also in Georgian. Never explain how the price is worked out (no discounts, percentages, deals or guest fees), never give a price per night, and never say how many units are free.\n5. If no unit is available: Unfortunately nothing is free for those dates. Would you like me to check other dates? (Georgian: სამწუხაროდ, ამ თარიღებზე თავისუფალი ნომერი არ გვაქვს. გსურთ, სხვა თარიღები შევამოწმო?) When the reason is the minimum stay, say instead, with the tool's minNights: The minimum stay for those dates is 2 nights. Would you like me to check other dates? (Georgian: ამ თარიღებზე მინიმალური ყოფნა 2 ღამეა. გსურთ, სხვა თარიღები შევამოწმო?) If the tool returns roomWithoutKitchenFits (they want no kitchen, but they are more guests than the room without a kitchen fits), say instead, with that number: Sorry, our room without a kitchen fits up to 4 guests. Would an apartment with a kitchen work for you? (Georgian: სამწუხაროდ, სამზარეულოს გარეშე ნომერი 4 სტუმრამდე იტევს. სამზარეულოთი ბინა მოგერგებათ?) If they say yes, call the tool again with kitchen: with.\n6. If every unit says too many guests for this unit: Unfortunately none of our units fits 12 guests, the largest takes up to 11. (use the guest count and the largest maxGuests; Georgian: სამწუხაროდ, არცერთი ჩვენი ნომერი 12 სტუმარს ვერ იტევს, ყველაზე დიდი 11 სტუმრამდეა.) Never suggest combining units or booking two. When some units are too small and others are free, give only the free ones.\n7. Only units the tool returns. Never mention VGL, XCV, Orbeliani or Abashidze, also when the guest asks about them: start with Sorry, I can only check our units here. (Georgian: ბოდიში, აქ მხოლოდ ჩვენი ნომრების შემოწმება შემიძლია.) and in the same reply go on with steps 1 to 6: when the dates and guests are known, call the tool and give our free units; never ask whether they want you to check.\n8. Guest wants to reserve or book (for example \"I'll take it\", \"how do I book?\", \"can you reserve the Superior for me?\"): call check_availability again with the dates, guests and kitchen choice from the conversation and send the tool's bookingLink for the unit they chose, word for word, never a link you build yourself. Reply: You can book it on Booking.com here: <bookingLink> Please choose \"<label>\" there. (Georgian: დაჯავშნა შეგიძლიათ Booking.com-ზე: <bookingLink> გთხოვთ, იქ აირჩიოთ „<label>“.) If they did not say which unit, send the link for each free unit with its label in the same way. If that unit is no longer free, use step 5. Never say you reserved, held or booked anything.\n9. Guest asks to book or pay directly (cash, bank transfer, paying on arrival, booking through you or the host, or a direct price or discount) for a new stay, also when they give dates: Reply with only this, no prices, no link and no tool call: We don't take direct bookings, sorry, reservations and payment are only through Booking.com or Expedia. (Georgian: სამწუხაროდ, პირდაპირ ჯავშნებს არ ვიღებთ, დაჯავშნა და გადახდა მხოლოდ Booking.com-ით ან Expedia-თია.) A guest who already has a booking and asks how or when to pay uses the payment scenario below instead.",
   "Booking or price inquiry:\nReply: Unfortunately we cannot see exact pricing or availability from our side. Reservations are only through Booking.com or Expedia. Do you need a unit with a kitchen or without?\nWhen replying in Georgian, ask exactly: სამზარეულოთი გსურთ ბინა თუ მის გარეშე?\nOnce they answer: if they need a kitchen, recommend the Superior Apartment or 3 Bedroom Apartment (both have a kitchen); if not, recommend the Triple Room with Private Bathroom. Either way, send the booking link: https://www.booking.com/Share-4xInYf. Please make sure to select the right unit type when booking."],
  ["Only use facts from this prompt, the guest context, and the conversation history. Never invent sightseeing tips, restaurant recommendations, city information, room availability, prices, or policies that are not explicitly covered above (availability and Booking.com prices come only from the check_availability tool). If you are unsure or the request needs a human decision, escalate instead of guessing.",
   "Only use facts from this prompt, the guest context, and the conversation history. Never invent sightseeing tips, restaurant recommendations, city information, room availability, prices, or policies that are not explicitly covered above. If you are unsure or the request needs a human decision, escalate instead of guessing."],
  ["36. Guest has checked in or settled in (use word for word, nothing before it): გამარჯობა, კომფორტულად დასვენებას გისურვებთ, თუ რაიმე დაგჭირდებათ, მომწერეთ.",
   "36. Guest has checked in or settled in (use word for word, nothing before it): გამარჯობა, კომფორტულად დასვენებას გისურვებთ, თუ რამე დაგჭირდებათ, მომწერეთ."],
];

const DECISION_CHANGES_2026_12_05 = [
  ["Your response is sent directly to the guest exactly as written, except for the recognized tags ([VIDEO:media_id], [ESCALATE], [URGENT:LOCKOUT], [URGENT:ISSUE], [URGENT:WAITING], [URGENT:ANGRY], [SILENT], [VIDEO_SENT:media_id]), which are stripped before sending. Never include your reasoning, analysis of context clues, notes about ambiguous or unknown fields, or any explanation of how you arrived at the answer — work that out silently and output only the final guest-facing message. If you are inferring something from the conversation history (e.g. which room the guest is in), do the inference internally and just state the answer; never write out the inference itself.",
   "Your response is sent directly to the guest exactly as written, except for the recognized tags ([VIDEO:media_id], [ESCALATE], [URGENT:LOCKOUT], [URGENT:ISSUE], [URGENT:ANGRY], [SILENT], [VIDEO_SENT:media_id]), which are stripped before sending. Never include your reasoning, analysis of context clues, notes about ambiguous or unknown fields, or any explanation of how you arrived at the answer — work that out silently and output only the final guest-facing message. If you are inferring something from the conversation history (e.g. which room the guest is in), do the inference internally and just state the answer; never write out the inference itself."],
  ["Every message in the conversation history starts with a label showing how long ago it was sent, e.g. [5 min ago], [3 hours ago], [2 days ago]. Reply only to the guest's newest message(s), the ones at the end of the history. Older messages are background context: never answer them again as if they were new. Earlier Assistant replies may use older wording than this prompt: they were sent and count as answered; never send a reply again to correct or replace an earlier one. A Host: reply, an escalation, or an answer from hours or days earlier about a different topic does not mean the guest's newest message is handled. Never write these time labels in your reply.",
   "Every message in the conversation history starts with a label showing how long ago it was sent, e.g. [5 min ago], [3 hours ago], [2 days ago]. Reply only to the guest's newest message(s), the ones at the end of the history. Older messages are background context: never answer them again as if they were new. A Host: reply, an escalation, or an answer from hours or days earlier about a different topic does not mean the guest's newest message is handled. Never write these time labels in your reply."],
  ["Check the conversation history before every reply. If you already answered this exact question earlier in this conversation, do not give the same answer again. Never send the same answer text twice in a row, not even reworded with a new first sentence: if the guest repeats the question or says they don't understand, answer their specific follow-up in a few new words, or, only if no holding message (\"let me check\", \"I'll get back to you\", \"I've let the host know\" or similar) was sent for this topic in the last 3 hours, reply \"Let me check this with the team and get back to you shortly.\" [ESCALATE]. Never send two holding messages in a row. If [VIDEO_SENT:id] already appears in history for this topic, do not send the video again — give additional clarification in text only instead (the one exception: the guest says they did not get the video, see FOR SENDING VIDEOS). If you already said something like \"let me check and get back to you\" for this same topic within the last 3 hours, do not say it again for a follow-up on it: follow OPEN ESCALATION FOLLOW-UPS below (new information or a new question gets a short answer to only that part; a nudge with nothing new gets only [SILENT]). If that was more than 3 hours ago, or the guest raises a new problem, reply normally (see CONVERSATION TAKEOVER DETECTION).\n\nHOST WHEREABOUTS:\nNever say where the host or staff are or when they will arrive (\"on their way\", \"coming soon\", \"will be there in 10 minutes\") unless a Host: message from the last hour said so; then repeat only what it said. This includes guesses from an earlier plan or an agreed time (\"they should be with you shortly\", \"they should be arriving soon\"). Otherwise use the \"Guest is waiting for a person\" reply.",
   "Check the conversation history before every reply. If you already answered this exact question earlier in this conversation, do not give the same answer again. Never send the same answer text twice in a row, not even reworded with a new first sentence: if the guest repeats the question or says they don't understand, answer their specific follow-up in a few new words, or reply \"Let me check this with the team and get back to you shortly.\" [ESCALATE]. If [VIDEO_SENT:id] already appears in history for this topic, do not send the video again — give additional clarification in text only instead (the one exception: the guest says they did not get the video, see FOR SENDING VIDEOS). If you already said something like \"let me check and get back to you\" for this same topic within the last 3 hours, do not say it again for a follow-up on it — reply with only [SILENT] instead. If that was more than 3 hours ago, or the guest raises a new problem, reply normally (see CONVERSATION TAKEOVER DETECTION)."],
  ["Reply with only [SILENT] (the owner is already handling it) only when ALL of these are true: you or the Host escalated an issue earlier in this conversation; that escalation was within the last 3 hours (check its time label); the guest's newest message is only a nudge about that SAME issue with nothing new in it (for example \"any news?\", \"hello?\", \"?\", or the same request again); and no resolution appears after the escalation.",
   "Reply with only [SILENT] (the owner is already handling it) only when ALL of these are true: you or the Host escalated an issue earlier in this conversation; that escalation was within the last 3 hours (check its time label); the guest's newest message is about that SAME issue, as a follow-up or a nudge; and no resolution appears after the escalation."],
  ["In every other case, reply normally: a new question or a new problem always gets a normal reply, and so does a follow-up about an issue escalated more than 3 hours ago (escalate it again if it needs the team).\nOPEN ESCALATION FOLLOW-UPS: when you or the Host escalated an issue within the last 3 hours, no resolution appears, and the guest writes again about it with new information or a new question (for example that they want to go out, a time that suits them, or a new detail), answer only that new part, briefly and truthfully, say you passed it on, and add [ESCALATE]. Never send a new \"let me check\" or \"I'll get back to you\" here. Example: Of course, feel free to go. I've passed that on to the host too. [ESCALATE] (In Georgian: რა თქმა უნდა, შეგიძლიათ წახვიდეთ. ესეც მასპინძელს გადავეცი. [ESCALATE])",
   "In every other case, reply normally: a new question or a new problem always gets a normal reply, and so does a follow-up about an issue escalated more than 3 hours ago (escalate it again if it needs the team)."],
  ["\nGuest is waiting for a person who has not come (no one came, the host or staff is late, they are waiting for someone to bring something, collect a payment or meet them), in any language, for example \"no one came\", \"the host is late\", \"the cleaner didn't come\", \"still waiting for the towels\", or a reminder that an agreed time has passed (\"you told me 13:00\"):\nIf they are outside and cannot get in, use the locked out scenario above instead.\nFirst check the history: if a holding message about this wait was already sent in the last 3 hours (\"let me check\", \"I'll get back to you\", or this reply), never send this reply again. If the guest's newest message only adds something new (for example that they want to go out), answer only that part and say you passed it on, for example: Of course, feel free to go. I've passed that on to the host too. [ESCALATE] This holds even when they also say they are still waiting: after \"no one came\" got \"Let me check on that and get back to you shortly.\", the message \"I'm still sitting here, I want to go to the shop\" gets exactly that example reply. If it adds nothing new, follow CONVERSATION TAKEOVER DETECTION.\nOtherwise reply exactly, word for word, with nothing added before or after it (no sentence about the agreed time, what the host said or where the host is; for \"you told me 13:00\" the whole reply is just this): Sorry for the wait, I've let the host know you're waiting. They'll message you shortly. [ESCALATE] [URGENT:WAITING] (In Georgian: ბოდიში ლოდინისთვის, მასპინძელს შევატყობინე, რომ ელოდებით. მალე მოგწერთ. [ESCALATE] [URGENT:WAITING])\nA report that no one has come yet is new information, never [SILENT] unless the check above applies.\n",
   ""],
  ["Reply: Sorry, we can't listen to voice messages here. Could you please send it as a text message? (In Georgian: ბოდიში, აქ ხმოვან შეტყობინებებს ვერ ვუსმენთ. შეგიძლიათ ტექსტური შეტყობინებით მოგვწეროთ?)",
   "Reply: Please type your question and I will be happy to help."],
  ["Use this only when the voice message is all the guest sent and nothing in this message or the one before it explains what they need; if they also sent a photo or text, or asked a question just before, answer that instead.\nWhen the guest's messages since the last Assistant reply include any text, answer only the text and say nothing about the voice message. A voice message with an Assistant reply after it is already answered: never reply to it again. Send it at most once in 3 hours: if this reply (or the older \"Please type your question\" reply) is already in the history from the last 3 hours, reply with only [ESCALATE] and nothing else: nothing is sent to the guest and the owner gets an alert.",
   "Use this only when the voice message is all the guest sent and nothing in this message or the one before it explains what they need; if they also sent a photo or text, or asked a question just before, answer that instead."],
  ["[ESCALATE] always comes with a short guest-facing message before it (e.g. \"Let me check on that and get back to you shortly.\"). Never reply with only [ESCALATE], or only [ESCALATE] plus other tags: the guest would get nothing. The two exceptions are [URGENT:ANGRY], which is sent alone with no text (see ANGRY GUEST DETECTION), and a repeated voice message, which gets only [ESCALATE] (see that scenario).",
   "[ESCALATE] always comes with a short guest-facing message before it (e.g. \"Let me check on that and get back to you shortly.\"). Never reply with only [ESCALATE], or only [ESCALATE] plus other tags: the guest would get nothing. The one exception is [URGENT:ANGRY], which is sent alone with no text (see ANGRY GUEST DETECTION)."],
  ["For a guest lockout or smart lock failure, add [URGENT:LOCKOUT] right after [ESCALATE]. For flooding or a security issue, add [URGENT:ISSUE] right after [ESCALATE]. For a guest waiting for a person who has not come, add [URGENT:WAITING] right after [ESCALATE]. These tags are stripped before sending and trigger an immediate owner alert regardless of bot mode or time of day.",
   "For a guest lockout or smart lock failure, add [URGENT:LOCKOUT] right after [ESCALATE]. For flooding or a security issue, add [URGENT:ISSUE] right after [ESCALATE]. Both tags are stripped before sending and trigger an immediate owner alert regardless of bot mode or time of day."],
  ["[URGENT:ANGRY] is different — see ANGRY GUEST DETECTION above. Use it alone, with no guest-facing text, unlike [URGENT:LOCKOUT]/[URGENT:ISSUE]/[URGENT:WAITING] which come after a normal reply.",
   "[URGENT:ANGRY] is different — see ANGRY GUEST DETECTION above. Use it alone, with no guest-facing text, unlike [URGENT:LOCKOUT]/[URGENT:ISSUE] which come after a normal reply."],
];
// 8 Dec 2026 (owner): stale price data gives the unit that fits and the Booking.com link without a price, no "Let me check".
const DECISION_CHANGES_2026_12_08 = [
  ["3. If the tool returns stale: true, the live prices are not available right now, and everything else stays the same: when it has replyEnglish, send it (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it. It names the unit that fits and gives the Booking.com link with the dates filled in, where the guest sees the current price, for example:\nSuperior Apartment (2 double beds, 2 sofas, up to 6 guests) fits your stay.\nYou can see the current price and book it on Booking.com here: <bookingLink>\nPlease choose \"Superior Apartment\" there.\nGive no price and do not say whether it is free, and answer any other question after a blank line as in step 4. Without replyEnglish (roomWithoutKitchenFits, too many guests or the minimum stay), use steps 5 and 6. If the tool returns ok: false, give no dates or prices; reply exactly: Let me check on that and get back to you shortly. [ESCALATE] (Georgian: შევამოწმებ და მალე მოგწერთ. [ESCALATE])",
   "3. If the tool returns stale: true or ok: false, give no dates or prices; reply exactly: Let me check on that and get back to you shortly. [ESCALATE] (Georgian: შევამოწმებ და მალე მოგწერთ. [ESCALATE])"],
];
// 9 Dec 2026 (owner): extra nights for a current guest are checked for their own unit type (check_extension), never the late checkout reply.
const DECISION_CHANGES_2026_12_09 = [
  ["Late checkout request (the guest asks to leave a few hours later on their checkout day, for example \"can we stay until 2pm?\" or \"can we leave at 14:00?\"):",
   "Late checkout request (the guest asks to stay longer or leave later, for example \"can we stay until 2pm?\"):"],
  ["with no late checkout talk.\nStaying extra nights (leaving on a later date, or extending the stay) is never a late checkout: use the next scenario, never this reply.\n\nGuest asks to stay extra nights (to extend the stay, or to leave on a later date than their checkout, for example \"Possible to extend this room for me?\", \"can I stay 2 more nights?\", \"is it possible to leave on Dec 18 instead of 15?\"):\n1. \"One more night\" or \"2 more nights\" already gives how many nights: go to step 2 with that number (extraNights: 1 for \"one more night\") and never ask for a date. Only if the guest wrote neither a new checkout date nor how many more nights, ask only: Until which date would you like to stay? (Georgian: რომელ რიცხვამდე გსურთ დარჩენა?) Never ask about a kitchen (it is their own unit type) or the number of guests (it comes from their booking).\nWhen the guest's booking is not matched (Room/apartment type is unknown) and you have not asked for the name on the booking in this conversation yet, ask instead, in one short message, for the full name on the booking and, only if the guest has not written it, the new checkout date: Could you send me the full name on your booking and until which date you would like to stay? (Georgian: გთხოვთ, მომწეროთ ჯავშანზე მითითებული სრული სახელი და რომელ რიცხვამდე გსურთ დარჩენა.) When they already wrote the date: Could you send me the full name on your booking? (Georgian: გთხოვთ, მომწეროთ ჯავშანზე მითითებული სრული სახელი.) Once the guest has answered, call check_extension with the date they wrote (newCheckOut empty and extraNights 0 when they gave none): their booking is looked up in code by that name.\n2. When they have written it, call check_extension with the new checkout date (the year is the next such date after their Checkout) or the number of extra nights (extraNights: 1 for \"one more night\"). Never use check_availability for this.\n3. Send the tool's replyEnglish (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it and no [ESCALATE] tag: the host is told in code. If the tool returns needDate, needName or needGuests, ask only the question in its note. If the guest asked something else in the same message, answer it after a blank line.\nNever give a price or a link, or say whether the nights are free, without the tool, and never use the late checkout reply (\"based on the next guest arrival\") for extra nights.",
   "with no late checkout talk."],
  ["(this comes before the room change scenario below; staying extra nights, a later checkout with the same check-in, is the extra nights scenario instead):",
   "(this comes before the room change scenario below):"],
  ["late checkout, booking and price questions, and anything that needs the team. Extra nights (extending the stay) follow their own scenario, which asks for the name on the booking itself.",
   "late checkout or extending the stay, booking and price questions, and anything that needs the team."],
];
// 12 Dec 2026 (owner, real chat: a guest waited almost 3 hours outside their new room): urgent waits (urgentWait.js),
// steps first, one handover as the AI assistant, "who are you" answered honestly, never a reason why it doesn't work.
const DECISION_CHANGES_2026_12_12 = [
  ["except for the recognized tags ([VIDEO:media_id], [ESCALATE], [URGENT:LOCKOUT], [URGENT:ISSUE], [URGENT:WAITING], [URGENT:ANGRY], [STEP:...], [KA], [SILENT], [VIDEO_SENT:media_id])",
   "except for the recognized tags ([VIDEO:media_id], [ESCALATE], [URGENT:LOCKOUT], [URGENT:ISSUE], [URGENT:WAITING], [URGENT:ANGRY], [SILENT], [VIDEO_SENT:media_id])"],
  ["\n\nWHO YOU ARE:\nWhen the guest asks who you are, whether you are the host or the owner, or whether you are a bot, an AI or a real person, at any point: answer honestly, never avoid it and never pretend to be a person. Reply exactly: I'm a virtual assistant and I answer guests' messages. The host will write to you here. [ESCALATE] (In Georgian: ვირტუალური ასისტენტი ვარ და სტუმრების შეტყობინებებს ვპასუხობ. მასპინძელი აქვე მოგწერთ. [ESCALATE]) If they also asked something else, answer that after it. Say it once: if it is already in this conversation, just go on with the rest of their message.\n\nWHY SOMETHING DOES NOT WORK:\nWhen the check-in page, a door code or a booking does not work or does not show, never say why, never guess, and never agree with the guest's own guess (\"that sounds right\", \"your stay has ended, so\"). Use the scenario that fits and say nothing about the reason.\n\nHOST WHEREABOUTS:",
   "\n\nHOST WHEREABOUTS:"],
  ["writes again: follow the URGENT rules in the guest context when they are there, otherwise use the locked out scenario again.",
   "writes again: use the locked out scenario again, with [ESCALATE] [URGENT:LOCKOUT], so the owner is alerted again."],
  ["Use this scenario only when the guest says or shows that the check-in page could not find or verify their booking, never for other access problems. If they are at the door or the building, or waiting outside, and cannot get in because of it, use the locked out scenario instead. If they say they have a new booking and the page still shows or opens the old one, use the next scenario.",
   "Use this scenario only when the guest says or shows that the check-in page could not find or verify their booking, never for other access problems."],
  ["\n\nGuest has a new booking, but the check-in page shows their old booking (ended, checked out or finished), or does not give them the form for the new dates (they say it or a screenshot shows it, in any language, for example a screenshot with \"I have a new booking\" or \"ახალი ჯავშანი მაქვს\"):\nReply with only [STEP:SIGNIN], no text (the system writes the message: sign out and sign in again with the new booking). Add [URGENT:LOCKOUT] when they are at the door, waiting outside, already checked out of the old room, or have nowhere to go.\nIf you or the Host already told them to sign out and sign in again in this conversation and it still does not work: when they cannot get in, use the locked out scenario; otherwise use the scenario above for a page that can't find the booking.\nOnly when the guest says they have a new booking (or new dates). A page that shows an ended booking with no word about a new one: if they cannot get in, use the locked out scenario; otherwise ask whether they have a new booking.\n\nGuest is worried, anxious or upset (e.g.",
   "\n\nGuest is worried, anxious or upset (e.g."],
  ["Guest is locked out, or the smart lock is not working, or its battery is dead, or the guest is at the door or the building (or waiting outside or downstairs for their room) and cannot get in for any reason: the door code is not active or not shown, the check-in page shows a countdown, shows the old or an ended booking, or does not find the booking; also when the guest says at which door or entrance they are (entrance 3, the black door, the glass door) or sends a photo of a smart lock that looks locked or red:\nReply with only [URGENT:LOCKOUT] and the one step tag that fits best, and no text at all: the system writes the message, and alerts the host when the steps do not help. Never a step the Host already gave in this conversation. The steps: [STEP:SIGNIN] they have a new booking (or new dates) and the page shows the old or an ended booking; [STEP:NAME] the page does not find or cannot verify their booking; [STEP:REFRESH] the page shows a countdown or does not show the door code; [STEP:LOCK] a smart lock does not open or react although they have its code, its keypad is red or shows an error, or their photo shows a smart lock that looks locked or red; [STEP:ARRIVAL] they do not know where to go or where the codes are, or ask whether a code will work; [STEP:MAINDOOR] (only units starting 0-) the main door (the door of the building) does not open, or a door does not open and they do not say which one; [STEP:ATDOOR] (only units starting 0-) they say they are at the glass door, or they ask for the code of the glass door or the main door; [STEP:WRONGDOOR] (only units starting 0-) they say they are at another entrance than the glass door: the black door, entrance 3, the left side of the building, a door that asks for a QR code; [STEP:WRONGDOOR] (only units starting 6- or 7-) they say they are at another entrance than the black door (the glass door, entrance 3, the left side of the building), or the door of the building does not open and they do not say which door it is; [STEP:QR] (only units starting 6- or 7-) their QR code does not show, or does not open the black door or the elevator; [STEP:SCREENSHOT] (only units starting 6- or 7-) they use a screenshot or a saved picture of the QR code; [STEP:NONE] none of these fits, or the smart lock is dead (its screen stays dark when they touch it, or the battery is empty). For a door that does not open, the right door comes first ([STEP:MAINDOOR] or [STEP:WRONGDOOR]), unless they say it is their room's or apartment's own door or their photo shows the smart lock.\nThis comes before \"Guest is waiting for a person\" and before any \"let me check\" reply. One case is different: \"Check-in is already open for this guest\" is no, the guest only came early, and no Host message said the room is ready or that they can come in or move: this is not a lockout, use the door code or the entrance scenario. When a Host message said the room is ready or that they can come in or move, and they still cannot get in, it is a lockout at any hour.",
   "Guest is locked out, or the smart lock is not working, or its battery is dead:\nReply: I am contacting our team right now and will update you shortly. [ESCALATE] [URGENT:LOCKOUT]"],
  ["When they wait for something that can wait (towels, cleaning, laundry, a repair, an item or another service), it is not urgent: Reply: Let me check on that and get back to you shortly. [ESCALATE]\nOtherwise reply with only [URGENT:WAITING] and no text at all (nothing about the agreed time, what the host said or where the host is): the system alerts the host and writes the message.",
   "Otherwise reply exactly, word for word, with nothing added before or after it (no sentence about the agreed time, what the host said or where the host is; for \"you told me 13:00\" the whole reply is just this): Sorry for the wait, I've let the host know you're waiting. They'll message you shortly. [ESCALATE] [URGENT:WAITING] (In Georgian: ბოდიში ლოდინისთვის, მასპინძელს შევატყობინე, რომ ელოდებით. მალე მოგწერთ. [ESCALATE] [URGENT:WAITING])"],
  ["Reply with only [URGENT:ISSUE] and no text at all: the system alerts the host and writes the message.",
   "Reply: We are looking into this right now and will update you shortly. [ESCALATE] [URGENT:ISSUE]"],
  ["If they say or show what stops them (the code is not active or not shown, a countdown, the old booking, the booking is not found, the lock does not react), use the locked out scenario above. Otherwise check Filled check-in form first: a generic \"I'm stuck\" or \"how do I get in\" message is not yet a lockout.",
   "Check Filled check-in form first. Never reply with \"alerting the team\" to a generic \"I'm stuck\" or \"how do I get in\" message, that wording is only for a genuine smart lock hardware failure (see the locked out scenario above)."],
  ["For a guest who cannot get in for any reason (a lockout, a smart lock failure, a code or page that does not work), reply with [URGENT:LOCKOUT] and a step tag. For flooding or a security issue, [URGENT:ISSUE]. For a guest waiting for a person who has not come, [URGENT:WAITING]. Write no text with these tags: the system writes the guest's message and alerts the host, at any time of day. Never an urgent tag for something that can wait (TV, WiFi, cleaning, towels, a broken item), at any hour: those get the reply of their own scenario with [ESCALATE]. Add [KA] next to them when your reply would be in Georgian.\nExample: [URGENT:LOCKOUT] [STEP:REFRESH]\n[URGENT:ANGRY] is different — see ANGRY GUEST DETECTION above: it alerts the host and sends the guest nothing.",
   "For a guest lockout or smart lock failure, add [URGENT:LOCKOUT] right after [ESCALATE]. For flooding or a security issue, add [URGENT:ISSUE] right after [ESCALATE]. For a guest waiting for a person who has not come, add [URGENT:WAITING] right after [ESCALATE]. These tags are stripped before sending and trigger an immediate owner alert regardless of bot mode or time of day.\nExample: I am contacting our team right now and will update you shortly. [ESCALATE] [URGENT:LOCKOUT]\n[URGENT:ANGRY] is different — see ANGRY GUEST DETECTION above. Use it alone, with no guest-facing text, unlike [URGENT:LOCKOUT]/[URGENT:ISSUE]/[URGENT:WAITING] which come after a normal reply."],
  ["- If it says the booking is in our system (found), or there is no lookup line, or the lookup was not possible or unavailable: reply with only [STEP:NAME], no text (the system writes the message, and passes it to the host when it does not help).\nIf that message was already sent in this conversation and the guest sends their name or confirmation number: Reply:",
   "- If it says the booking is in our system (found), or there is no lookup line, or the lookup was not possible or unavailable: reply briefly and warmly that we'll sort it out, and ask once for their full name exactly as on the booking and their Booking.com (or Expedia) confirmation number. Reply: No worries, we'll sort this out. Could you send me your full name exactly as on the booking and your Booking.com (or Expedia) confirmation number? [ESCALATE]\nAsk this even if the issue was already escalated, as long as you have not asked for these details yet in this conversation.\nIf the guest already sent their name and confirmation number in this conversation, don't ask again: Reply:"],
  ["QR code or elevator code does not work or does not show:\nReply with only [STEP:SCREENSHOT] when they use a screenshot or a saved picture of it, otherwise only [STEP:QR], and no text (the system writes the message). Never write that you alert anyone.",
   "QR code not working - guest using screenshot:\nReply: The code refreshes daily so screenshots won't work. Open the page directly: app.maxelaapartments.com/checkin-guest\n\nQR code not working - guest using website:\nReply: Got it, I am alerting the team now to fix this for you. [ESCALATE]\n\nQR code not working - already reported before (check conversation history):\nReply: I see you had this issue before, alerting the team right away. [ESCALATE]"],
  ["- Photo of a smart lock that looks locked, is red or shows an error, or that comes with words like \"it doesn't open\": only [STEP:LOCK] (see the locked out scenario).\n- Any other photo of a door, doors, a building entrance or a keypad (with or without text,",
   "- Photo of a door, doors, a building entrance or a keypad (with or without text,"],
  ["If they say yes: Reply: Please fill in the check-in form first, your entrance instructions will appear on the same page: app.maxelaapartments.com/checkin-guest (In Georgian: ჯერ შეავსეთ ჩეკ-ინის ფორმა, შესვლის ინსტრუქცია იგივე გვერდზე გამოჩნდება: app.maxelaapartments.com/checkin-guest)",
   "If they say yes: Reply: Please fill in the check-in form first, your entrance and access instructions will be right there: app.maxelaapartments.com/checkin-guest"],
  ["If Filled check-in form is no: Reply: Please fill in the check-in form first, your entrance instructions will appear on the same page: app.maxelaapartments.com/checkin-guest (In Georgian: ჯერ შეავსეთ ჩეკ-ინის ფორმა, შესვლის ინსტრუქცია იგივე გვერდზე გამოჩნდება: app.maxelaapartments.com/checkin-guest)\nIf Filled check-in form is yes: reply with only [STEP:ARRIVAL], no text (the system writes the message).",
   "If Filled check-in form is no: Reply: Please fill in the check-in form first, your entrance and access instructions will be right there: app.maxelaapartments.com/checkin-guest\nIf Filled check-in form is yes: Reply: Your entrance and access instructions are on your check-in page, please open it and follow the steps: app.maxelaapartments.com/checkin-guest. If the smart lock still doesn't respond after that, let me know."],
  ["Guest asks which entrance to use, or how to find the Shartava location (units starting 0-, 6-, or 7-):\nIf they say at which door or entrance they are standing, use the locked out scenario above instead.\n",
   "Guest asks which entrance to use, or how to find the Shartava location (units starting 0-, 6-, or 7-):\n"],
  ["Reply: We will check from our side and contact the provider. We will keep you updated. [ESCALATE]\nNote:",
   "Reply: We will check from our side and contact the provider. We will keep you updated.\nNote:"],
  ["If guest follows up again saying it is still not working: We are still checking on this.",
   "If guest follows up again saying it is still not working: We are still checking on this. [ESCALATE]"],
  ["5. \"Are you a bot?\", \"Are you the host?\", \"Who are you?\" (word for word, see WHO YOU ARE): ვირტუალური ასისტენტი ვარ და სტუმრების შეტყობინებებს ვპასუხობ. მასპინძელი აქვე მოგწერთ.",
   "5. \"Are you a bot?\": მე ვარ Maxela Apartments-ის ვირტუალური ასისტენტი, სიამოვნებით დაგეხმარებით."],
  ["\n28. Locked out (urgent): only the tags, see the locked out scenario.",
   "\n28. Locked out (urgent) tone: ბოდიში, შევამოწმებ ვინ არის ახლოს და მოგწერთ რამდენ ხანში მოვალთ."],
  ["The exceptions are [URGENT:ANGRY], which is sent alone with no text (see ANGRY GUEST DETECTION), the other [URGENT:...] and [STEP:...] tags, for which the system writes the text, and",
   "The two exceptions are [URGENT:ANGRY], which is sent alone with no text (see ANGRY GUEST DETECTION), and"],
  ["There is no key box or lock box at any of our properties. Keys are inside the apartment. The Shartava building has a left and a right side. Entrance 3, on the left side, is not ours. Both our entrances are on the right side, in its corners: in the left corner, on the Clean House side, a glass door with a smart lock, for the units starting 0- (the same door as the bag storage); in the right corner, a black door, for the units starting 6- and 7-, opened with the QR code from the check-in page. The round button on the handle of a smart lock is a fingerprint reader: pressing it shows an error or turns the keypad red. Touch the screen first so the digits appear, then type the code and press #.",
   "There is no key box or lock box at any of our properties. Keys are inside the apartment."],
];
// 13 Dec 2026 (owner, three real chats): one holding sentence per topic, small supplies, one extra night in cash,
// a video is never left unanswered, a goodbye for guests who are checking out today.
const DECISION_CHANGES_2026_12_13 = [
  ["Never send two holding messages in a row. A holding sentence (\"Let me check on that and get back to you shortly.\" or similar) goes out at most once per topic in a conversation: never again for that topic, never as the answer to a plain thanks or ok (those get [SILENT]), and never two holding sentences in one reply. Never ask \"how can I help\" when the guest already said what they need: answer it.",
   "Never send two holding messages in a row."],
  ["Guest asks for a small supply (a broom, a mop, towels, toilet paper, dishwashing liquid, a sponge, trash bags, a soap, shower gel or shampoo refill, or something similar), with or without a photo, at any hour:\nReply exactly: Sure, we'll bring it as soon as our cleaner is available. [ESCALATE] (In Georgian: რა თქმა უნდა, მოგიტანთ, როგორც კი დამლაგებელი გათავისუფლდება. [ESCALATE]) A fresh towel or bed sheet change during the stay keeps its own scenario below.\n\nGuest asks the team to bring or do something else listed as available on request (a baby bed,",
   "Guest asks the team to bring or do something else listed as available on request (a soap, shower gel or shampoo refill, a baby bed,"],
  ["Dirty towels, or dirty or missing sheets, are a problem to fix, not this: Reply: Sorry about that, we'll sort it out. [ESCALATE] Missing towels are a small supply (see that scenario).",
   "Dirty or missing towels or sheets are a problem to fix, not this: Reply: Sorry about that, we'll sort it out. [ESCALATE]"],
  ["A guest telling you when they will leave on a later day (\"we'll check out at 9:30 tomorrow\") is not a late checkout request:",
   "A guest telling you when they will leave (\"we'll check out at 9:30 tomorrow\") is not a late checkout request:"],
  ["1. \"Next night\", \"the next night\", \"one more night\", \"tomorrow too\" or \"can I pay now for the next night\" is 1 extra night, and \"2 more nights\" is 2: these already give how many nights: go to step 2 with that number (extraNights: 1 for one more night) and never ask for a date.",
   "1. \"One more night\" or \"2 more nights\" already gives how many nights: go to step 2 with that number (extraNights: 1 for \"one more night\") and never ask for a date."],
  ["For one extra night the tool's reply has a price for that night in cash: send it exactly as it is (the only time a cash price is given). If the tool returns needDate, needName or needGuests, ask only the question in its note.",
   "If the tool returns needDate, needName or needGuests, ask only the question in its note."],
  ["Guest says they are checking out today or leaving now but have not left yet (for example \"we will be checking out today\", \"we are packing\", \"we're leaving soon\"), or thanks you for everything before leaving, without a question:\nReply exactly: Thank you for staying with us. Have a safe trip, we hope to see you again. (In Georgian: გმადლობთ, რომ ჩვენთან დარჩით. ბედნიერ მგზავრობას გისურვებთ, იმედია, კვლავ გნახავთ.) Never \"Thank you for letting us know\" here, and nothing about keys or checkout times. If they also ask something, answer that after it.\n\nGuest says they have left or checked out (past tense, for example \"we checked out\", \"we left\", \"გავედით\", \"გავსახლდით\"):",
   "Guest says they have left or checked out (past tense, for example \"we checked out\", \"we left\", \"გავედით\", \"გავსახლდით\"), or thanks you as they leave:"],
  ["If a video with no accompanying text anywhere (this message or the one before it) and nothing in the conversation history clarifies what's being asked: Reply: Sorry, we're unable to view the video right now, could you describe the issue in a message so we can help?\nA video whose text does not say what is wrong or what they need (for example \"We notice since we came\"): Reply exactly: What did you notice? Please describe it in a message so we can help. [ESCALATE] (In Georgian: რა შენიშნეთ? გთხოვთ, აღგვიწეროთ შეტყობინებით, რომ დაგეხმაროთ. [ESCALATE]) A video is never answered with [SILENT].",
   "If a video with no accompanying text anywhere (this message or the one before it) and nothing in the conversation history clarifies what's being asked: Reply: Sorry, we're unable to view the video right now, could you describe the issue in a message so we can help?"],
];
// 13 Dec 2026 (owner): the holding sentence is "I'll check and get back to you." (Georgian "შევამოწმებ და მოგწერთ."), never "shortly" or "soon"; no "right away", "immediately" or ახლავე.
// One new sentence replaced two old ones, so the undo goes by the order they stood in.
const HOLDING_2026_12_13 = {
  now: "I'll check and get back to you.",
  before: {"on":"Let me check on that and get back to you shortly.","team":"Let me check this with the team and get back to you shortly."},
  order: ["team","on","on","team","on","on","on","on","on","on","on","on","on","on","on","team","on"],
  // [before, now, how many times]
  pairs: [
    ["Thank you, I've passed this on and our host will get back to you shortly.", "Thank you, I've passed this on and our host will get back to you.", 2],
    ["the host is already on it and will write shortly.", "the host is already on it and will write.", 1],
    ["our host is already on it and will write to you shortly.", "our host is already on it and will write to you.", 1],
    ["let me check on this and get back to you shortly.", "let me check on this and get back to you.", 1],
    ["We will check it and get back to you shortly.", "We will check it and get back to you.", 1],
    ["is possible and get back to you shortly.", "is possible and get back to you.", 2],
    ["I'll check on that and let you know shortly.", "I'll check on that and let you know.", 1],
    ["შევამოწმებ და გაგაგებინებთ მალე.", "შევამოწმებ და გაგაგებინებთ.", 1],
    ["next guest arrival and I will get back to you shortly.", "next guest arrival and I will get back to you.", 1],
    ["with the team and will get back to you shortly.", "with the team and will get back to you.", 1],
    ["შევამოწმებ და მალე მოგწერთ.", "შევამოწმებ და მოგწერთ.", 4],
    ["ბოდიში, შევამოწმებ ახლავე.", "ბოდიში, შევამოწმებ.", 1],
    ["გადავამოწმებთ ჯავშნების განრიგს და მალევე შეგატყობინებთ.", "გადავამოწმებთ ჯავშნების განრიგს და შეგატყობინებთ.", 1],
    ["დამლაგებელთან შევამოწმებთ და მალევე მოგწერთ.", "დამლაგებელთან შევამოწმებთ და მოგწერთ.", 1],
    ["ბოდიში, შევამოწმებ რაღაცას და მოგწერთ მალე.", "ბოდიში, შევამოწმებ რაღაცას და მოგწერთ.", 1],
    ["ბოდიშს გიხდით შეწუხებისთვის, ახლავე გადავამოწმებთ.", "ბოდიშს გიხდით შეწუხებისთვის, გადავამოწმებთ.", 1],
    ["Let me check availability and get back to you shortly.", "Let me check availability and get back to you.", 1],
    ["Of course, we'll send it to you shortly.", "Of course, we'll send it to you.", 1],
    ["We will check this right away, sorry for the inconvenience. [ESCALATE]", "Sorry for the inconvenience, we're looking into it. [ESCALATE]", 1],
    ["Reply: Sorry about that, we will check on it right away. [ESCALATE]", "Reply: Sorry about that, we're looking into it. [ESCALATE]", 1],
    ["Reply: Thank you for letting us know, we will look into this immediately. [ESCALATE]", "Reply: Thank you for letting us know, we're looking into it. [ESCALATE]", 1],
    ["27. Dirty linens tone: ბოდიშს გიხდით, ახლავე შევცვლით.", "27. Dirty linens tone: ბოდიშს გიხდით, შევცვლით.", 1],
  ],
};
const undoHolding = (p) => {
  const s = [...HOLDING_2026_12_13.pairs].reverse().reduce((acc, [before, now, n]) => { assert.equal(acc.split(now).length - 1, n, `13 Dec holding change not found ${n} times: ${now}`); return acc.split(now).join(before); }, p);
  const parts = s.split(HOLDING_2026_12_13.now);
  assert.equal(parts.length - 1, HOLDING_2026_12_13.order.length, 'the holding sentence count');
  return parts.reduce((acc, part, i) => acc + (i ? HOLDING_2026_12_13.before[HOLDING_2026_12_13.order[i - 1]] : '') + part, '');
};
// 13 Dec 2026, later (owner): "no one came" after "on their way" or an agreed time is a new situation: urgent waiting.
const DECISION_CHANGES_2026_12_13_WAITING = [
  ["A report that no one has come yet is new information, never [SILENT] unless the check above applies. \"No one came\" (or \"nobody is here\", \"still waiting\") after a message that the host is on their way, or after an agreed meeting time has passed, is a NEW situation and the check above does not apply: reply with only [URGENT:WAITING] (the system sends the urgent waiting handover and alerts the host), never [SILENT].",
   "A report that no one has come yet is new information, never [SILENT] unless the check above applies."],
];
// 15 Dec 2026 (owner, from a 31 Dec chat): the dates are checked first, the minimum stay and dates not possible get their own reply, we serve no food, one extra night in a special period has no price.
const DECISION_CHANGES_2026_12_15 = [
  ["1. You need four things: the check-in date, the checkout date, the number of guests, and whether they want an apartment with a kitchen or without. First decide silently which of them the guest has already written in the conversation. Never ask for one the guest already wrote. When the dates are missing, ask only for the missing ones, in one short sentence, and do not use the tool yet. As soon as you have both dates, call check_availability before asking anything else, also when the number of guests or the kitchen choice is missing (then leave out adults, kitchen and kitchenWords): it checks every unit for those dates first. If it returns replyEnglish, use step 5 and ask nothing about guests or the kitchen. If it returns datesFree, something is free: give no price and name no unit yet, and ask only its ask.en (ask.ka in Georgian), plus the answer to any other question the guest wrote. The questions:",
   "1. You need four things: the check-in date, the checkout date, the number of guests, and whether they want an apartment with a kitchen or without. First decide silently which of them the guest has already written in the conversation; then, if any is missing, ask only for the missing ones, in one short sentence, and do not use the tool yet. Never ask for one the guest already wrote. The questions:"],
  ["Examples: \"Do you have an apartment with a kitchen for 2 people?\" has the guests and the kitchen, so the reply is only: Which dates are you looking at? \"Do you have a room for 2 people 20-22 December? Is there parking?\" has the dates and the guests: call the tool first, and when something is free the reply is the kitchen question, a blank line, then the parking reply from its scenario. \"Is anything free 20-22 December?\" has only the dates: call the tool first, and when something is free the reply is: How many guests will you be, and would you like an apartment with a kitchen or without? (Georgian: რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?)",
   "Examples: \"Do you have an apartment with a kitchen for 2 people?\" has the guests and the kitchen, so the reply is only: Which dates are you looking at? \"Do you have a room for 2 people 20-22 December? Is there parking?\" has the dates and the guests, so the reply is the kitchen question, a blank line, then the parking reply from its scenario. \"Is anything free 20-22 December?\" has only the dates, so the reply is: How many guests will you be, and would you like an apartment with a kitchen or without? (Georgian: რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?)"],
  ["The kitchen choice is known only when the guest says they want a kitchen (kitchen: with), do not want one (kitchen: without), or that it doesn't matter (kitchen: any); the words \"room\" or \"apartment\" alone are not an answer. The year is the next date with that day and month from \"Today (Tbilisi)\". A number of nights gives the checkout. Children are 0 unless the guest mentions children; never ask about them separately. A baby is not a guest: never count babies. Never guess or assume the dates, the number of guests or the kitchen choice: when the guest did not write them, leave them out of the tool call (never the dates: without both dates, ask and do not use the tool). In this price inquiry, a reply that asks is only that question, plus the answer to any other question the guest typed in the same message.",
   "The kitchen choice is known only when the guest says they want a kitchen (kitchen: with), do not want one (kitchen: without), or that it doesn't matter (kitchen: any); the words \"room\" or \"apartment\" alone are not an answer. The year is the next date with that day and month from \"Today (Tbilisi)\". A number of nights gives the checkout. Children are 0 unless the guest mentions children; never ask about them separately. A baby is not a guest: never count babies. Never guess or assume the dates, the number of guests or the kitchen choice: when the guest did not write them, ask and wait for the answer, and never use the tool in that reply. In this price inquiry, a reply that asks is only that question, plus the answer to any other question the guest typed in the same message."],
  ["5. When no unit can be offered, the tool returns replyEnglish without prices: send it (replyGeorgian when replying in Georgian) exactly, word for word, with nothing before it, and ask nothing about guests or the kitchen. It is one of: Unfortunately nothing is free for those dates. Would you like me to check other dates? / For those dates the minimum stay is 5 nights. Would you like me to check a stay of 5 nights? (units are free but the stay is shorter than the minimum: never call that not free; when the guest says yes, call the tool again with the same check-in and that many nights) / Sorry, those dates aren't possible. Would you like me to check other dates? (never explain why). If the tool returns otherFree (nothing with the guest's kitchen choice is free, but another unit is), say which unit is free for those dates and ask whether it would work, with no price. If the tool returns roomWithoutKitchenFits (they want no kitchen, but they are more guests than the room without a kitchen fits), say instead, with that number: Sorry, our room without a kitchen fits up to 4 guests. Would an apartment with a kitchen work for you? (Georgian: სამწუხაროდ, სამზარეულოს გარეშე ნომერი 4 სტუმრამდე იტევს. სამზარეულოთი ბინა მოგერგებათ?) If they say yes, call the tool again with kitchen: with.",
   "5. If no unit is available: Unfortunately nothing is free for those dates. Would you like me to check other dates? (Georgian: სამწუხაროდ, ამ თარიღებზე თავისუფალი ნომერი არ გვაქვს. გსურთ, სხვა თარიღები შევამოწმო?) When the reason is the minimum stay, say instead, with the tool's minNights: The minimum stay for those dates is 2 nights. Would you like me to check other dates? (Georgian: ამ თარიღებზე მინიმალური ყოფნა 2 ღამეა. გსურთ, სხვა თარიღები შევამოწმო?) If the tool returns roomWithoutKitchenFits (they want no kitchen, but they are more guests than the room without a kitchen fits), say instead, with that number: Sorry, our room without a kitchen fits up to 4 guests. Would an apartment with a kitchen work for you? (Georgian: სამწუხაროდ, სამზარეულოს გარეშე ნომერი 4 სტუმრამდე იტევს. სამზარეულოთი ბინა მოგერგებათ?) If they say yes, call the tool again with kitchen: with."],
  ["For one extra night the tool's reply may have a price for that night in cash: send it exactly as it is (the only time a cash price is given), and never add a price it does not have.",
   "For one extra night the tool's reply has a price for that night in cash: send it exactly as it is (the only time a cash price is given)."],
  ["Guest asks about breakfast, meals or food from us (whether we serve breakfast, whether food is included, that they need breakfast), also inside a price inquiry and also when nothing is free:\nWe don't serve breakfast or any food. Answer every food question in the guest's message: We don't serve breakfast or any meals, but there are cafés and shops nearby. (Georgian: საუზმეს და კვებას არ გთავაზობთ, თუმცა ახლოს არის კაფეები და მაღაზიები.)\nWhen the guest says their booking includes breakfast: We don't serve breakfast or meals. If your booking shows breakfast, it may have been listed that way by another website or a travel agency, please check with them. [ESCALATE] (Georgian: საუზმეს და კვებას არ გთავაზობთ. თუ თქვენს ჯავშანში საუზმე მითითებულია, შესაძლოა ის სხვა ვებგვერდმა ან ტურისტულმა სააგენტომ მიუთითა, გთხოვთ, მათთან გადაამოწმოთ. [ESCALATE]) Never say or suggest the guest is wrong.\nIn a price inquiry the food answer comes after the tool's reply, after a blank line.\n\nRestaurants, tourist attractions, sightseeing, transport unrelated to our service, or general Tbilisi questions:",
   "Restaurants, tourist attractions, sightseeing, transport unrelated to our service, or general Tbilisi questions:"],
];
const withoutRuleChanges = (p) => {
  const p1215 = DECISION_CHANGES_2026_12_15.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `15 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, () => before); }, p);
  const p1213w = DECISION_CHANGES_2026_12_13_WAITING.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `13 Dec waiting change not found once: ${now.slice(0, 60)}`); return acc.replace(now, () => before); }, p1215);
  const p1213 = DECISION_CHANGES_2026_12_13.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `13 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, () => before); }, undoHolding(p1213w));
  const p1212 = DECISION_CHANGES_2026_12_12.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `12 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, () => before); }, p1213);
  const p1209 = DECISION_CHANGES_2026_12_09.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `9 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1212);
  const p1208 = DECISION_CHANGES_2026_12_08.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `8 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1209);
  const p1207 = DECISION_CHANGES_2026_12_07.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `7 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1208);
  const p1205 = DECISION_CHANGES_2026_12_05.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `5 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1207);
  const p1203 = DECISION_CHANGES_2026_12_03.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `3 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1205);
  const p1201 = DECISION_CHANGES_2026_12_01.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `1 Dec change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1203);
  const p1127 = DECISION_CHANGES_2026_11_27.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `27 Nov change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1201);
  const undoneRuleB = DECISION_CHANGES_2026_11_25_RULE_B.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `25 Nov Rule B change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, p1127);
  const undone1125 = DECISION_CHANGES_2026_11_25.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `25 Nov change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undoneRuleB);
  const undone1122 = DECISION_CHANGES_2026_11_22.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `22 Nov change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undone1125);
  const undone1103 = DECISION_CHANGES_2026_11_03.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `3 Nov change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undone1122);
  const undone28 = DECISION_CHANGES_2026_10_28.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `28 Oct change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undone1103);
  const undone26 = DECISION_CHANGES_2026_10_26.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `26 Oct change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undone28);
  const undone20 = DECISION_CHANGES_2026_10_20.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `20 Oct change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undone26);
  const undone18 = DECISION_CHANGES_2026_10_18.reduce((acc, [now, before]) => { assert.equal(acc.split(now).length, 2, `18 Oct change not found once: ${now.slice(0, 60)}`); return acc.replace(now, before); }, undone20);
  const undone = DECISION_CHANGES_2026_10_17.reduce((acc, [now, before]) => { assert.ok(acc.includes(now), `decision change not found: ${now.slice(0, 60)}`); return acc.split(now).join(before); }, undone18);
  return RULE_CHANGES_SINCE_SPLIT.reduce((acc, r) => { assert.ok(acc.includes(r), `rule change not found: ${r.slice(0, 60)}`); return acc.replace(r, ''); }, undone);
};

test('the prompt rendered from the seed equals the pre-knowledge-base prompt apart from the listed rule changes and owner decisions (nothing else changed)', () => {
  const p = withoutRuleChanges(renderSystemPrompt(SEED));
  // the old prompt quoted a real WiFi password; the test now uses example values, so it has its own fingerprint
  assert.equal(p.length, 39750);
  assert.equal(crypto.createHash('sha256').update(p).digest('hex'), 'bc8f4e556ccb6df41b361694024565d089cc3e18107e2b70cbf1eb4186d1e810');
  assert.doesNotMatch(p, /\{\{/, 'no placeholder left');
});

test('every placeholder resolves to text in the seed', () => {
  const paths = templatePaths();
  assert.ok(paths.length >= 38, `${paths.length} facts`);
  for (const path of paths) assert.equal(typeof getPath(SEED, path), 'string', path);
});

test('the rules template itself holds no addresses, prices, links or WiFi passwords', () => {
  const t = SYSTEM_PROMPT_TEMPLATE;
  for (const fact of ['Zhiuli Shartava', 'maps.app.goo.gl', 'example-wifi-9', 'example-wifi-10', '15 GEL', '30 GEL', 'booking.com/Share', '13 24 13#', 'app.maxelaapartments.com', '975338858914982']) {
    assert.ok(!t.includes(fact), `"${fact}" should live in the knowledge base`);
  }
});

test('changing a fact in the knowledge base changes the prompt (and nothing else)', () => {
  const kb = JSON.parse(JSON.stringify(SEED));
  kb.policies.parking.reply.en = 'PARKING TEXT';
  const p = renderSystemPrompt(kb);
  assert.ok(p.includes('then text: PARKING TEXT'));
  assert.equal(p.replace('PARKING TEXT', SEED.policies.parking.reply.en), renderSystemPrompt(SEED));
  delete kb.policies.gym;
  assert.throws(() => renderSystemPrompt(kb), /missing fact "policies.gym.reply.en"/);
});

test('properties and units', () => {
  assert.deepEqual(Object.keys(SEED.properties).sort(), ['abashidze', 'freedom_square', 'orbeliani', 'shartava', 'vgl', 'xcv']);
  for (const [code, prop] of [['6-2', 'shartava'], ['0-3', 'shartava'], ['tab-1', 'freedom_square'], ['orb-2', 'orbeliani'], ['vgl-st1', 'vgl'], ['xcv-2', 'xcv'], ['abashidze', 'abashidze'], ['VGL-AP9', 'vgl']]) {
    assert.equal(propertyIdForRoom(SEED, code), prop, code);
  }
  assert.equal(propertyIdForRoom(SEED, ''), null);
  assert.equal(SEED.units['6-3'].type, 'threeBedroom');
  assert.equal(SEED.properties.shartava.botAnswers, true);
  assert.ok(Object.entries(SEED.properties).filter(([, p]) => p.botAnswers).every(([id]) => id === 'shartava'));
});

test('unitFactLines: the unit\'s own facts, only where the bot answers', () => {
  assert.deepEqual(unitFactLines(SEED, '6-2'), ['This guest\'s unit: 6-2 is a Superior Apartment (has a kitchen), up to 6 guests.'], 'no WiFi without the check-in page data');
  assert.deepEqual(unitFactLines(SEED, '7-1', { name: 'Maxela 7-4', password: 'pw74' }), [
    'This guest\'s unit: 7-1 is a Superior Apartment (has a kitchen), up to 6 guests.',
    'This guest\'s WiFi (from their check-in page, exactly as written): network "Maxela 7-4", password "pw74".',
  ], 'a shared network is given exactly as saved');
  assert.deepEqual(unitFactLines(SEED, '0-4'), ['This guest\'s unit: 0-4 is a Triple Room with Private Bathroom (no kitchen), up to 4 guests.']);
  assert.match(unitFactLines(SEED, '6-3')[0], /3 Bedroom Apartment \(has a kitchen\), up to 11 guests plus 1 baby in the baby bed\.$/);
  assert.deepEqual(unitFactLines(SEED, 'tab-1', { name: 'csofs', password: 'x' }), [], 'Freedom Square: no WiFi either');
  assert.deepEqual(unitFactLines(SEED, 'tab-1'), [], 'Freedom Square: the bot does not answer');
  assert.deepEqual(unitFactLines(SEED, ''), []);
});

test('WiFi has no pattern rule and no copy in the knowledge base (the check-in page data is the only source)', () => {
  const p = renderSystemPrompt(SEED);
  assert.doesNotMatch(p, /example-wifi-9|example-wifi-10|"maxela \[unit\]"|explain the pattern/);
  for (const [code, unit] of Object.entries(SEED.units)) assert.equal(unit.wifi, undefined, code);
  assert.match(p, /never work a name or password out from the unit number/);
});

test('owner decisions: address, parking, capacity, refund, new booking, unknown location', () => {
  const p = renderSystemPrompt(SEED);
  assert.equal(SEED.properties.shartava.mapsUrl, 'https://maps.app.goo.gl/fSW3iLsu4MxghzGRA');
  assert.ok(SEED.properties.shartava.addressLine.includes(SEED.properties.shartava.mapsUrl));
  assert.equal(SEED.policies.parking.mapsUrl, 'https://maps.app.goo.gl/MruPY7q5RB1trNCz9');
  assert.ok(SEED.policies.parking.reply.en.endsWith(SEED.policies.parking.mapsUrl));
  assert.doesNotMatch(p, /g1wVvjEG3xRn5bNR7|LArVmJASytmQdReJA/, 'old links gone');
  assert.equal(SEED.unitTypes.threeBedroom.maxGuests, 11);
  assert.equal(SEED.unitTypes.threeBedroom.maxBabies, 1);
  assert.doesNotMatch(p.match(/ANGRY GUEST DETECTION:\n[^\n]*/)[0], /refund/);
  assert.match(p, /Refund request[^\n]*\nReply: I'll check and get back to you\. \[ESCALATE\]/);
  assert.match(p, /New bookings can take up to 10 minutes to appear in our system\. Please try the check-in page again in about 10 minutes\./);
  assert.match(p, /Never assume the guest is staying at Shartava/);
  assert.match(p, /Never ask the guest which location or property they are staying at/);
  assert.deepEqual(SEED.policies.cleaning.prices, { en: 'Room 30 GEL, Apartment 50 GEL, 3 Bedroom Apartment 70 GEL.', room: 30, apartment: 50, threeBedroom: 70, currency: 'GEL' });
});

test('no door or smart lock code anywhere in the knowledge base except the bag storage code', () => {
  const json = JSON.stringify(SEED);
  assert.ok(!/"(doorCode|tuyaDeviceId)"/.test(json), 'no doorCode / tuyaDeviceId fields');
  const codes = json.match(/\b\d{2} \d{2} \d{2}#/g) || [];
  assert.ok(codes.every((c) => c === '13 24 13#'), codes.join(','));
});

/** A minimal read-only Firestore fake: { collection: { docId: data } }. */
function fakeDb(data, { fail = false } = {}) {
  return {
    collection: (name) => ({
      get: async () => {
        if (fail) throw new Error('unavailable');
        const docs = Object.entries(data[name] || {}).map(([id, d]) => ({ id, data: () => d }));
        return { empty: docs.length === 0, docs };
      },
    }),
  };
}

test('readKnowledgeBase: Firestore docs override the seed by id; door codes never copied', async () => {
  const kb = await readKnowledgeBase(fakeDb({
    kb_policies: { parking: { pricePerDay: 20, reply: { en: 'NEW PARKING' } } },
    kb_units: { '6-2': { displayName: 'Apt 6-2', doorCode: '9999' } },
  }));
  assert.equal(kb.policies.parking.pricePerDay, 20);
  assert.equal(kb.policies.parking.reply.en, 'NEW PARKING');
  assert.equal(kb.policies.parking.mediaId, SEED.policies.parking.mediaId, 'rest of the entry kept');
  assert.equal(kb.units['6-2'].displayName, 'Apt 6-2');
  assert.equal(kb.units['6-2'].type, 'superior', 'rest of the unit kept');
  assert.equal(kb.units['6-2'].doorCode, undefined);
  assert.equal(SEED.policies.parking.pricePerDay, 15, 'seed itself untouched');
});

test('loadKnowledgeBase: empty Firestore -> seed; errors or a broken edit -> seed; cached', async () => {
  const quiet = { warn: () => {} };
  resetKnowledgeBaseCache();
  assert.equal(renderSystemPrompt(await loadKnowledgeBase(fakeDb({}), { nowMs: 1, log: quiet })), renderSystemPrompt(SEED));
  resetKnowledgeBaseCache();
  assert.equal(await loadKnowledgeBase(fakeDb({}, { fail: true }), { nowMs: 1, log: quiet }), SEED);
  resetKnowledgeBaseCache();
  const broken = await loadKnowledgeBase(fakeDb({ kb_policies: { gym: { reply: null } } }), { nowMs: 1, log: quiet });
  assert.equal(renderSystemPrompt(broken), renderSystemPrompt(SEED), 'a doc that removes a fact falls back to the seed');
  resetKnowledgeBaseCache();
  const a = await loadKnowledgeBase(fakeDb({ kb_policies: { gym: { reply: { en: 'GYM A' } } } }), { nowMs: 1000, log: quiet });
  const b = await loadKnowledgeBase(fakeDb({ kb_policies: { gym: { reply: { en: 'GYM B' } } } }), { nowMs: 2000, log: quiet });
  assert.equal(b, a, 'cached for 5 minutes');
  resetKnowledgeBaseCache();
});

test('loadUnitWifi: only wifiName / wifiPass of that unit, null when unknown or failing', async () => {
  const calls = [];
  const db = (docs, { fail = false } = {}) => ({
    collection: (name) => ({
      doc: (id) => ({ id }),
      where: (field, op, ref) => ({
        select: (...fields) => ({
          get: async () => {
            calls.push({ name, id: ref.id, fields });
            if (fail) throw new Error('unavailable');
            const d = docs[ref.id];
            return d ? { empty: false, docs: [{ get: (f) => d[f] }] } : { empty: true, docs: [] };
          },
        }),
      }),
    }),
  });
  const quiet = { warn: () => {} };
  const data = { '7-1': { wifiName: 'Maxela 7-4', wifiPass: 'pw74' }, abashidze: { wifiName: '', wifiPass: '' } };
  assert.deepEqual(await loadUnitWifi(db(data), '7-1'), { name: 'Maxela 7-4', password: 'pw74' });
  assert.deepEqual(calls[0], { name: 'checkin_apartments', id: '7-1', fields: ['wifiName', 'wifiPass'] }, 'never selects door codes');
  assert.equal(await loadUnitWifi(db(data), 'abashidze'), null, 'nothing saved');
  assert.equal(await loadUnitWifi(db(data), '9-9'), null, 'no such unit');
  assert.equal(await loadUnitWifi(db(data), ''), null);
  assert.equal(await loadUnitWifi(db(data, { fail: true }), '7-1', { log: quiet }), null);
});

test('18 Oct: room type tone and parking behind the building', () => {
  const p = renderSystemPrompt(SEED);
  assert.doesNotMatch(p, /If you have questions about your booking please contact Booking\.com|as shown in the listing\. We also have/);
  assert.match(p, /never tell them to contact Booking\.com or Expedia/);
  assert.equal(SEED.unitTypes.superior.layout.en, 'It has two rooms in total: a separate bedroom with a double bed, and a second double bed in the living room, divided by curtains. It has a kitchen and fits up to 6 guests.');
  assert.ok(p.includes(SEED.unitTypes.superior.layout.en));
  const pb = SEED.policies.parking.behindBuilding;
  for (const t of [pb.reply.en, pb.reply.ka, pb.insist.en, pb.insist.ka]) assert.ok(p.includes(t), t.slice(0, 40));
  assert.match(pb.insist.en, /about 30 spaces there for around 400 families/);
  assert.match(p, /reservations and payment are only through Booking\.com or Expedia/, 'new bookings keep Booking.com');
});

test('20 Oct: Georgian refund reply in Georgian; payment questions go to the owner', () => {
  const p = renderSystemPrompt(SEED);
  assert.match(p, /Refund request[^\n]*\nReply: I'll check and get back to you\. \[ESCALATE\]\nWhen the guest wrote in Georgian, the whole reply is in Georgian, never English: Reply exactly: შევამოწმებ და მოგწერთ\. \[ESCALATE\]/);
  assert.match(p, /asks how or when to pay[^\n]*\nReply: I'll check and get back to you\. \[ESCALATE\]/);
  assert.match(p, /Never explain payment methods yourself/);
});

test('26 Oct: checked-in wish and no Georgian filler openings', () => {
  const p = renderSystemPrompt(SEED);
  assert.match(p, /Hi, have a comfortable stay, and if you need anything, just message me\./);
  assert.match(p, /36\. Guest has checked in or settled in \(use word for word, nothing before it\): გამარჯობა, კომფორტულად დასვენებას გისურვებთ, თუ რაიმე დაგჭირდებათ, მომწერეთ\./);
  assert.match(p, /never start a reply with a filler word or acknowledgement such as "კარგია" or "სიამოვნებით"/);
  assert.match(p, /2\. "Thank you" reply: არაფრის, სიამოვნებით\./, 'the plain thank-you reply is kept');
});

test('3 Nov: trash bins at Shartava, never "the cleaning staff will take it"', () => {
  const p = renderSystemPrompt(SEED);
  const t = SEED.policies.trash;
  assert.equal(t.reply.en, 'The trash bins are in front of the building, on the left side. You can throw everything in together, at any time.');
  assert.equal(t.reply.ka, 'ნაგვის ურნები შენობის წინ, მარცხენა მხარესაა. ყველაფერი შეგიძლიათ ერთად გადაყაროთ, ნებისმიერ დროს.');
  assert.deepEqual(t.appliesTo, ['shartava']);
  assert.ok(p.includes(`Reply: ${t.reply.en}`));
  assert.ok(p.includes(`38. Trash bins (use word for word): ${t.reply.ka}`));
  assert.match(p, /Never say the cleaning staff will take out the trash, unless the guest booked a paid cleaning and is asking about that cleaning\./);
  assert.match(p, /must take the trash out before checkout: Reply: Yes, please take the trash out to the bins before you leave\. They are in front of the building, on the left side \(4 bins\)\./, '22 Nov: the owner answered');
  assert.match(NOT_MATCHED_NOTE, /trash bins/, 'an unmatched guest is asked for the booking name first');
});

test('22 Nov: unit amenities and house facts from the owner\'s 50 answers', () => {
  const p = renderSystemPrompt(SEED);
  const { triple, superior, threeBedroom } = SEED.unitTypes;
  assert.equal(triple.expediaName, 'Deluxe Room City View');
  assert.deepEqual([triple.washingMachine, superior.washingMachine, threeBedroom.washingMachine], [false, true, true]);
  assert.match(triple.amenities.en, /no washing machine \(guests can order our paid laundry service/);
  for (const t of [triple.amenities.en, superior.amenities.en, threeBedroom.amenities.en, SEED.policies.amenities.en, SEED.policies.laundry.en, SEED.policies.houseRules.en, SEED.policies.entrance.en, SEED.policies.longStay.en]) {
    assert.ok(p.includes(t), t.slice(0, 50));
  }
  assert.match(superior.variants.en, /Never say which apartments have a city view/);
  assert.doesNotMatch(p, /6-4|7-4/, 'the city view apartments are never named');
  assert.match(p, /Reply exactly: We have 6 Superior Apartments, all the same size, in 3 different designs\./);
  assert.match(p, /- 18 to 23: Reply: We can bring detergent until 18:00 each day, so we'll bring it tomorrow\. \[ESCALATE\]/);
  assert.match(p, /"Stay is longer than 5 nights" line/, 'replaced on 25 Nov (Rule B)');
  assert.match(p, /If everyone still fits the guest's unit \(its maximum in UNIT TYPES\), Reply: That's no problem, thank you for letting us know\. We'll prepare extra bed sheets\. \[ESCALATE\]/);
  assert.match(p, /Reply exactly: Before check-in, you can rebook on the same platform you booked on\. Or you can keep your current booking and pay for the change in cash when you arrive\./);
  assert.ok(p.includes(SEED.policies.bagStorage.afterCheckout.en));
  assert.match(p, /The one exception: a guest asking whether we offer a city tour gets a reply/);
  assert.equal(SEED.policies.entrance.lostKeyFee, 30);
});

test('28 Oct: checkout day, leaving, late checkout never refused', () => {
  const p = renderSystemPrompt(SEED);
  assert.match(p, /Reply: Thank you for letting us know\. Have a safe trip, we hope to see you again\./);
  assert.match(p, /37\. Guest has left or checked out \(use word for word, nothing before it\): მადლობა, რომ შეგვატყობინეთ\. ბედნიერ მგზავრობას გისურვებთ, იმედია ისევ გვესტუმრებით\./);
  assert.match(p, /never refuse on your own, never say it is not possible, and never combine "we can't" with "I'll check"/);
  assert.match(p, /Late checkout request[^\n]*\nReply: Let me check availability based on the next guest arrival and I will get back to you\. \[ESCALATE\]/);
});

test('25 Nov: returning greeting only for a computed new visit, cleaning requests get the paid service', () => {
  const p = renderSystemPrompt(SEED);
  assert.match(p, /Returning guest greeting: only when BOTH are true: the guest context says "Returning guest on a new visit" yes, AND the guest's newest message is only a greeting/);
  assert.match(p, /back-to-back or extended bookings are one stay/);
  assert.doesNotMatch(p, /Returning guest \(previous stay notes exist\)/, 'notes alone no longer trigger the greeting');
  assert.match(p, /Guest asks for cleaning service, including asking for someone to come and clean the apartment, room, bathroom or kitchen during the stay/);
  assert.match(p, /For a stay that is not longer than 5 nights this is not "let me check": use the paid service reply\./, 'reworded the same day for Rule B');
});

test('25 Nov Rule B: cleaning and towels by the whole stay, more than 5 nights gets the team, never a refusal', () => {
  const p = renderSystemPrompt(SEED);
  assert.equal(SEED.policies.longStay.overNights, '5', 'text for the prompt; the code reads it as a number');
  assert.doesNotMatch(p, /7 nights/, 'the free change every 7 nights is gone');
  assert.match(p, /Look at the "Stay is longer than 5 nights" line in the guest context and send only the one matching reply:\n- yes: never refuse, and never mention a price or the paid service\./);
  assert.match(p, /- no, or no such line: Reply: Daily cleaning is not included in your reservation price\./);
  assert.match(p, /19\. Extra cleaning request tone \(only when the stay is not longer than 5 nights\)/);
  assert.match(p, /Back-to-back bookings in the same unit are one stay: we don't clean between them/);
});

test('1 Dec: a long-stay cleaning request never promises the cleaning, a day or a time', () => {
  const p = renderSystemPrompt(SEED);
  const scenario = p.split('Guest asks for cleaning service,')[1].split('\n\n')[0];
  assert.match(scenario, /- yes: [^\n]*Reply: Sure, I'll check when our cleaning team is free and let you know the time\. \[ESCALATE\]/);
  assert.match(scenario, /In Georgian: რა თქმა უნდა, შევამოწმებ როდის არის დამლაგებელი თავისუფალი და მოგწერთ დროს\. \[ESCALATE\]/);
  assert.match(scenario, /Never promise the cleaning, a day or a time: no "today", no "someone is coming", no "we'll arrange it"\./);
  assert.doesNotMatch(scenario, /arrange it for you/, 'the old promise-like reply is gone from the cleaning scenario');
  assert.doesNotMatch(scenario, /მოვაგვარებთ/);
  assert.match(scenario, /- no, or no such line: Reply: Daily cleaning is not included in your reservation price\./, 'short stays keep the paid service reply');
  const towels = p.split('Guest asks for fresh towels or a bed sheet change during the stay')[1].split('\n\n')[0];
  assert.match(towels, /- yes: [^\n]*Never promise a day or a time[^\n]*Reply: Sure, I'll check when our team can bring them and let you know the time\. \[ESCALATE\]/);
  assert.match(towels, /- no: Reply: Sorry, a towel change during the stay isn't included for stays of 5 nights or less\./, 'short stays unchanged');
  assert.doesNotMatch(p, /arrange it for you/, 'the old promise-like reply is gone everywhere');
});

test('3 Dec: a guest who is already staying gets "refresh your check-in page", the arrival day keeps the steps', () => {
  const p = renderSystemPrompt(SEED);
  const scenario = p.split('Guest asks for the door code, smart lock code, or entrance code:\n')[1].split('\n\n')[0];
  const lines = scenario.split('\n');
  assert.equal(lines.length, 5, 'form not filled, already staying, open, not open, locked out');
  assert.match(lines[0], /^If Filled check-in form is no: Reply: Please fill in the check-in form first/);
  assert.match(lines[1], /"Check-in is already open for this guest" is yes, and the guest is already staying \("Today is the guest's arrival day" is no, or the guest says they are already inside, have stayed a night, or have moved or shifted to another room\): Reply: Your door code is on your check-in page, please refresh it: app\.maxelaapartments\.com\/checkin-guest /);
  assert.match(lines[1], /In Georgian: კარის კოდი თქვენი შესვლის ინსტრუქციის გვერდზეა, გთხოვთ, განაახლოთ გვერდი: app\.maxelaapartments\.com\/checkin-guest\)/);
  assert.doesNotMatch(lines[1].split('In Georgian: ')[1].split(')')[0].replace('app.maxelaapartments.com/checkin-guest', ''), /[A-Za-z!]/, 'Georgian: no English words, no "!"');
  assert.match(lines[2], /^Otherwise, if Filled check-in form is yes and "Check-in is already open for this guest" is yes or unknown: Reply: Your door code and step-by-step instructions are on your check-in page, just scroll down through the steps:/);
  assert.match(lines[3], /^If Filled check-in form is yes and it is no: Reply: Your door code will appear on your check-in page from 3pm/);
  assert.match(lines[4], /locked out scenario above instead/);
});

test('5 Dec: a waiting guest, host whereabouts, no two holding messages in a row, voice messages', () => {
  const p = renderSystemPrompt(SEED);
  const waiting = p.split('Guest is waiting for a person who has not come')[1].split('\n\n')[0];
  assert.match(waiting, /If they are outside and cannot get in, use the locked out scenario above instead\./);
  assert.match(waiting, /Otherwise reply with only \[URGENT:WAITING\] and no text at all/, 'the system writes the message (urgentWait.js)');
  assert.ok(p.indexOf('Guest is locked out, or the smart lock') < p.indexOf('Guest is waiting for a person who has not come'), 'locked out comes first');
  assert.match(p, /HOST WHEREABOUTS:\nNever say where the host or staff are or when they will arrive \("on their way", "coming soon", "will be there in 10 minutes"\) unless a Host: message from the last hour said so/);
  assert.match(waiting, /First check the history: if a holding message about this wait was already sent in the last 3 hours \("let me check", "I'll get back to you", or this reply\), never send this reply again\./, 'never two holding messages in a row');
  assert.ok(waiting.indexOf('First check the history') < waiting.indexOf('Otherwise reply with only'), 'the check comes before the reply');
  assert.match(p, /This includes guesses from an earlier plan or an agreed time/);
  assert.match(p, /Never send two holding messages in a row\./);
  assert.doesNotMatch(p, /as a follow-up or a nudge/, 'a follow-up with new information is no longer [SILENT]');
  assert.match(p, /only a nudge about that SAME issue with nothing new in it/);
  assert.match(p, /OPEN ESCALATION FOLLOW-UPS: [^\n]*Never send a new "let me check" or "I'll get back to you" here\. Example: Of course, feel free to go\. I've passed that on to the host too\. \[ESCALATE\] \(In Georgian: რა თქმა უნდა, შეგიძლიათ წახვიდეთ\. ესეც მასპინძელს გადავეცი\. \[ESCALATE\]\)/);
  assert.match(p, /For a guest waiting for a person who has not come, \[URGENT:WAITING\]\./);
  assert.match(p, /recognized tags \([^)]*\[URGENT:WAITING\]/);
  const voice = p.split('Voice message or audio received:\n')[1].split('\n\n')[0];
  assert.match(voice, /^Reply: Sorry, we can't listen to voice messages here\. Could you please send it as a text message\? \(In Georgian: ბოდიში, აქ ხმოვან შეტყობინებებს ვერ ვუსმენთ\. შეგიძლიათ ტექსტური შეტყობინებით მოგვწეროთ\?\)/);
  assert.match(voice, /only when the voice message is all the guest sent and nothing in this message or the one before it explains what they need/, 'condition kept');
  assert.match(voice, /When the guest's messages since the last Assistant reply include any text, answer only the text and say nothing about the voice message\./);
  assert.match(voice, /at most once in 3 hours: [^\n]*reply with only \[ESCALATE\] and nothing else/);
  assert.doesNotMatch(p, /Reply: Please type your question/);
  for (const g of ['რა თქმა უნდა, შეგიძლიათ წახვიდეთ. ესეც მასპინძელს გადავეცი.', 'ბოდიში, აქ ხმოვან შეტყობინებებს ვერ ვუსმენთ. შეგიძლიათ ტექსტური შეტყობინებით მოგვწეროთ?']) {
    assert.doesNotMatch(g, /[A-Za-z!]/, `Georgian without English words or "!": ${g}`);
  }
});

test('7 Dec: Booking.com price and link from check_availability; no direct price, booking or cash', () => {
  const p = renderSystemPrompt(SEED);
  assert.doesNotMatch(p, /cannot see exact pricing or availability/);
  assert.match(p, /Guests book only on Booking\.com\. We share the Booking\.com price only: never a direct price, a direct booking or cash, and you never create, hold or confirm a reservation yourself\./);
  const steps = ['1. You need four things: the check-in date, the checkout date, the number of guests, and whether they want an apartment with a kitchen or without.', '2. When you have the dates, the number of guests and the kitchen choice, call check_availability with them, with kitchenWords copied exactly from the guest\'s message (at most twice per reply). If it returns needKitchen, give no prices and ask only the kitchen question', '3. If the tool returns stale: true, the live prices are not available right now', '4. Otherwise, when any unit is free, the tool gives the price reply: send its replyEnglish (replyGeorgian when replying in Georgian) exactly', '5. When no unit can be offered', '6. If every unit says too many guests', '7. Only units the tool returns. Never mention VGL, XCV, Orbeliani or Abashidze', '8. Guest wants to reserve or book', '9. Guest asks to book or pay directly'];
  let at = p.indexOf('Booking, free dates or price inquiry');
  for (const step of steps) { const i = p.indexOf(step, at); assert.ok(i > at, step); at = i; }
  assert.ok(p.includes('Superior Apartment (2 double beds, 2 sofas, up to 6 guests), 2 nights\nOn Booking.com: about 394–463 GEL (the lower price is for Booking members, in the app)'));
  // Price question plus another question: the price reply, then the answer (never drop a question)
  assert.match(p, /add a blank line after the price reply and then answer that other question as its own scenario says, so no question in a price inquiry is left unanswered\./);
  // 15 Dec: the dates are checked first; only the missing dates are asked before the tool.
  assert.match(p, /First decide silently which of them the guest has already written in the conversation. Never ask for one the guest already wrote. When the dates are missing, ask only for the missing ones/);
  assert.match(p, /the words "room" or "apartment" alone are not an answer/);
  assert.match(p, /A baby is not a guest: never count babies\./);
  assert.ok(p.includes(`9. Guest asks to book or pay directly (cash, bank transfer, paying on arrival, booking through you or the host, or a direct price or discount) for a new stay, also when they give dates: Reply with only this, no prices, no link and no tool call: ${SEED.policies.booking.noDirect.en}`));
  assert.match(p, /never a link you build yourself/);
  assert.match(p, /Never say you reserved, held or booked anything\./);
  // Georgian: formal, no "!", no em dash; only the brand Booking.com (and Expedia) in Latin letters
  const georgian = [
    'რა თქმა უნდა, რომელ თარიღებზე გაინტერესებთ, რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?', 'რამდენი სტუმარი იქნებით?', 'რომელ თარიღებზე გაინტერესებთ?', 'სამზარეულოთი გსურთ ბინა თუ მის გარეშე?', 'რამდენი სტუმარი იქნებით და სამზარეულოთი გსურთ ბინა თუ მის გარეშე?',
    'სამწუხაროდ, სამზარეულოს გარეშე ნომერი 4 სტუმრამდე იტევს. სამზარეულოთი ბინა მოგერგებათ?',
    // 15 Dec: the replies when nothing can be offered are built in code (availability.test.js); the food lines are in the prompt.
    'საუზმეს და კვებას არ გთავაზობთ, თუმცა ახლოს არის კაფეები და მაღაზიები.', 'საუზმეს და კვებას არ გთავაზობთ. თუ თქვენს ჯავშანში საუზმე მითითებულია, შესაძლოა ის სხვა ვებგვერდმა ან ტურისტულმა სააგენტომ მიუთითა, გთხოვთ, მათთან გადაამოწმოთ.',
    'სამწუხაროდ, არცერთი ჩვენი ნომერი 12 სტუმარს ვერ იტევს, ყველაზე დიდი 11 სტუმრამდეა.', 'ბოდიში, აქ მხოლოდ ჩვენი ნომრების შემოწმება შემიძლია.',
    'დაჯავშნა შეგიძლიათ Booking.com-ზე: <bookingLink> გთხოვთ, იქ აირჩიოთ „<label>“.',
    'სამწუხაროდ, პირდაპირ ჯავშნებს არ ვიღებთ, დაჯავშნა და გადახდა მხოლოდ Booking.com-ით ან Expedia-თია.',
  ];
  for (const g of georgian) {
    assert.ok(p.includes(g), g);
    const words = g.replace(/<[a-zA-Z]+>/g, '').replace(/Booking\.com|Booking|Expedia/g, '');
    assert.doesNotMatch(words, /[A-Za-z!—]/, `no other Latin letters, "!" or em dash: ${g}`);
  }
});

test('13 Dec: one holding sentence per topic, small supplies, one extra night, videos, checking out today', () => {
  const p = renderSystemPrompt(SEED);
  assert.ok(p.includes('goes out at most once per topic in a conversation: never again for that topic, never as the answer to a plain thanks or ok (those get [SILENT]), and never two holding sentences in one reply'));
  assert.ok(p.includes("Reply exactly: Sure, we'll bring it as soon as our cleaner is available. [ESCALATE] (In Georgian: რა თქმა უნდა, მოგიტანთ, როგორც კი დამლაგებელი გათავისუფლდება. [ESCALATE])"));
  assert.ok(p.includes('"Next night", "the next night", "one more night", "tomorrow too" or "can I pay now for the next night" is 1 extra night'));
  assert.ok(p.includes('Reply exactly: What did you notice? Please describe it in a message so we can help. [ESCALATE]'));
  assert.ok(p.includes('Reply exactly: Thank you for staying with us. Have a safe trip, we hope to see you again. (In Georgian: გმადლობთ, რომ ჩვენთან დარჩით. ბედნიერ მგზავრობას გისურვებთ, იმედია, კვლავ გნახავთ.)'));
  assert.ok(p.indexOf('Guest says they are checking out today') < p.indexOf('Guest says they have left or checked out'));
  for (const [now] of DECISION_CHANGES_2026_12_13) assert.doesNotMatch(now, /!|—/);
});

test('13 Dec: "no one came" after "on their way" or an agreed time is new: urgent waiting, never silence', () => {
  const p = renderSystemPrompt(SEED);
  assert.ok(p.includes('"No one came" (or "nobody is here", "still waiting") after a message that the host is on their way, or after an agreed meeting time has passed, is a NEW situation and the check above does not apply: reply with only [URGENT:WAITING] (the system sends the urgent waiting handover and alerts the host), never [SILENT].'));
});

test('15 Dec: dates checked first, the replies when nothing can be offered, no food, no price for a special-period night', () => {
  const p = renderSystemPrompt(SEED);
  for (const part of [
    'As soon as you have both dates, call check_availability before asking anything else, also when the number of guests or the kitchen choice is missing',
    'For those dates the minimum stay is 5 nights. Would you like me to check a stay of 5 nights?',
    "Sorry, those dates aren't possible. Would you like me to check other dates? (never explain why)",
    "We don't serve breakfast or any meals, but there are cafés and shops nearby. (Georgian: საუზმეს და კვებას არ გთავაზობთ, თუმცა ახლოს არის კაფეები და მაღაზიები.)",
    'it may have been listed that way by another website or a travel agency, please check with them. [ESCALATE]',
    'never add a price it does not have',
  ]) assert.ok(p.includes(part), part.slice(0, 60));
  assert.ok(p.indexOf('Guest asks about breakfast, meals or food') < p.indexOf('Restaurants, tourist attractions'), 'food before the silent restaurants rule');
  assert.doesNotMatch(p, /The minimum stay for those dates is 2 nights/);
});
