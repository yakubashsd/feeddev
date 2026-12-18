"use strict";
// The field mappings and builders mirror the workspace editor.
const { JSDOM } = require("jsdom");
const { DOMParser } = new JSDOM("").window;

    function escapeXml(value = "") {
      return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&apos;");
    }

    function cdata(value = "") {
      return String(value).replaceAll("]]>", "]]]]><![CDATA[>");
    }

    function numberValue(value) {
      const n = Number(String(value).replace(",", "."));
      return Number.isFinite(n) ? n : 0;
    }

    function photoList(item) {
      return String(item.photos || "").split(/\n+/).map(v => v.trim()).filter(Boolean);
    }

    function isBrandedLayoutUrl(url = "") {
      return /\/layouts\/(?:branded-|planirovka-na-podlozhke-|auto-)|(?:^|[\/_-])(?:branded-|planirovka-na-podlozhke-)/i.test(String(url));
    }

    function feedImageList(item) {
      const layout = sourceLayoutPhoto(item);
      const photos = photoList(item).filter(url => url !== layout);
      const branded = photos.filter(isBrandedLayoutUrl);
      const otherPhotos = photos.filter(url => !isBrandedLayoutUrl(url));
      if (branded.length) return [branded[0], layout, ...otherPhotos].filter(Boolean);
      return [layout, ...photos].filter(Boolean);
    }

    function sourceLayoutPhoto(item = {}) {
      const current = String(item.layoutPhoto || "").trim();
      if (!current) return "";
      const currentKind = layoutPhotoKind(current);
      if (["apartment", "generic", "unknown"].includes(currentKind)) {
        const preferred = preferredLayoutPhoto("", photoList(item));
        return layoutPhotoKind(preferred) === "apartment" ? preferred : current;
      }
      const preferred = preferredLayoutPhoto("", photoList(item));
      return ["apartment", "generic"].includes(layoutPhotoKind(preferred)) ? preferred : "";
    }

    function layoutPhotoKind(url = "") {
      const value = String(url || "").trim();
      if (!value) return "unknown";
      if (isBrandedLayoutUrl(value)) return "branded";
      const pathname = (() => {
        try {
          return new URL(value).pathname.toLowerCase();
        } catch {
          return value.split(/[?#]/, 1)[0].toLowerCase();
        }
      })();
      const hasToken = pattern => new RegExp(`(?:^|[\\/_-])(?:${pattern})(?=$|[\\/_-]|\\.)`, "i").test(pathname);
      if (/\/uploads\/layout(?:s)?\//i.test(pathname)) return "floor";
      if (hasToken("floor(?:[\\s_-]?(?:plan|scheme|layout))?|floorplan|etazh(?:ny|n)?|этаж(?:н(?:ый|ая|ые)|а)?|level|section|entrance|podjezd|podezd|building(?:[\\s_-]?(?:plan|scheme|layout))?|house(?:[\\s_-]?(?:plan|scheme|layout))?|masterplan|siteplan")) return "floor";
      if (hasToken("preset|apartment|apartments|flat|flats|unit")) return "apartment";
      if (hasToken("layout|layouts|plan|plans")) return "generic";
      return "unknown";
    }

    function preferredLayoutPhoto(explicit = "", images = []) {
      const candidates = [explicit, ...images].map(url => String(url || "").trim()).filter(Boolean);
      const usable = candidates.filter(url => layoutPhotoKind(url) !== "floor");
      return usable.find(url => layoutPhotoKind(url) === "apartment")
        || usable.find(url => layoutPhotoKind(url) === "generic")
        || (explicit && usable.includes(String(explicit).trim()) ? String(explicit).trim() : "")
        || "";
    }

    function textOf(node, selectors, fallback = "") {
      for (const selector of selectors) {
        const value = node.querySelector(selector)?.textContent?.trim();
        if (value) return value;
      }
      return fallback;
    }

    function detectPlatform(doc, sourceUrl = "") {
      const url = sourceUrl.toLowerCase();
      if (doc.querySelector("Ads > Ad, Ad") || url.includes("avito")) return "avito";
      if (doc.querySelector("realty-feed offer, offer[internal-id]") || url.includes("yandex")) return "yandex";
      if (doc.querySelector("DomclickFeed Offer, Offer") || url.includes("domclick")) return "domclick";
      return "cian";
    }

    function inferBalconyOrLoggia(node) {
      const explicit = Array.from(node.querySelectorAll("BalconyOrLoggiaMulti > Option")).map(option => option.textContent.trim()).filter(Boolean);
      if (explicit.length) return explicit.join(", ");
      const values = [];
      if (numberValue(textOf(node, ["BalconiesCount", "BalconyCount"])) > 0) values.push("Балкон");
      if (numberValue(textOf(node, ["LoggiasCount", "LoggiaCount"])) > 0) values.push("Лоджия");
      return values.join(", ");
    }

    function inferBathroomType(node) {
      const explicit = Array.from(node.querySelectorAll("BathroomMulti > Option")).map(option => option.textContent.trim()).filter(Boolean);
      if (explicit.length) return explicit.join(", ");
      const values = [];
      if (numberValue(textOf(node, ["CombinedWcsCount", "CombinedBathroomsCount"])) > 0) values.push("Совмещенный");
      if (numberValue(textOf(node, ["SeparateWcsCount", "SeparateBathroomsCount"])) > 0) values.push("Раздельный");
      return values.join(", ");
    }

    function normalizeHouseTypeForEditor(value = "") {
      const normalized = String(value).trim().toLowerCase();
      return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : "";
    }

    function inferLayoutPhoto(node) {
      const explicit = textOf(node, ["LayoutPhoto FullUrl", "LayoutPhoto", "layout-photo"]);
      const images = Array.from(node.querySelectorAll("Photos PhotoSchema FullUrl, Images Image, image, Photo"))
        .map(el => el.getAttribute("url") || el.textContent.trim()).filter(Boolean)
      return preferredLayoutPhoto(explicit, images);
    }

    function parseXmlFile(text, sourceUrl = "") {
      const doc = new DOMParser().parseFromString(text, "application/xml");
      const parseError = doc.querySelector("parsererror");
      if (parseError) throw new Error("XML не удалось прочитать");
      const platform = detectPlatform(doc, sourceUrl);
      const selector = platform === "cian" ? "object" : platform === "avito" ? "Ad" : platform === "yandex" ? "offer" : "Offer";
      const nodes = Array.from(doc.querySelectorAll(selector));
      const objects = nodes.map((node, index) => ({
        externalId: textOf(node, ["ExternalId", "Id"], node.getAttribute("internal-id") || `object-${index + 1}`),
        description: textOf(node, ["Description", "description"]),
        address: textOf(node, ["Address", "address", "location address"]),
        phone: textOf(node, ["PhoneSchema Number", "ContactPhone", "Phone", "phone", "sales-agent phone"]).replace(/^\+7/, ""),
        totalArea: textOf(node, ["TotalArea", "Square", "area value", "total-area value"]),
        livingArea: textOf(node, ["LivingArea", "LivingSpace", "living-space value"]),
        kitchenArea: textOf(node, ["KitchenArea", "KitchenSpace", "kitchen-space value"]),
        latitude: textOf(node, ["Latitude", "location latitude"]),
        longitude: textOf(node, ["Longitude", "location longitude"]),
        layoutPhoto: inferLayoutPhoto(node),
        photos: Array.from(node.querySelectorAll("Photos PhotoSchema FullUrl, Images Image, image, Photo")).map(el => el.getAttribute("url") || el.textContent.trim()).filter(Boolean).join("\n"),
        rooms: textOf(node, ["FlatRoomsCount", "Rooms", "rooms"]),
        isApartments: node.querySelector("IsApartments")?.textContent || "false",
        balconyOrLoggia: inferBalconyOrLoggia(node),
        bathroomType: inferBathroomType(node),
        floor: textOf(node, ["FloorNumber", "Floor", "floor"]),
        complexId: textOf(node, ["JKSchema > Id", "yandex-building-id"]),
        complexName: textOf(node, ["JKSchema > Name", "ComplexName", "building-name"]),
        houseId: textOf(node, ["House > Id", "yandex-house-id"]),
        flatNumber: textOf(node, ["FlatNumber"]),
        sectionNumber: textOf(node, ["SectionNumber", "building-section"]),
        developer: textOf(node, ["Developer", "PropertyRights", "sales-agent organization"]),
        decoration: ({
          "Черновая": "rough", "Предчистовая": "preFine", "Чистовая": "fine", "Без отделки": "without",
          "Ремонт": "repair", "Ремонт бежевый": "repairBeige", "Ремонт серый": "repairGray"
        }[node.querySelector("Decoration")?.textContent?.trim()] || node.querySelector("Decoration")?.textContent?.trim() || "preFine"),
        buildingName: textOf(node, ["Building > Name", "building-name", "ComplexName"]),
        houseType: normalizeHouseTypeForEditor(textOf(node, ["HouseType", "building-type"])),
        avitoNewDevelopmentId: textOf(node, ["NewDevelopmentId"]),
        avitoBuildingName: textOf(node, ["DevelopmentsBuildingName"]),
        floorsCount: textOf(node, ["FloorsCount", "Floors", "floors-total", "FloorsTotal"]),
        ceilingHeight: textOf(node, ["CeilingHeight"]),
        quarter: node.querySelector("Quarter")?.textContent || "first",
        year: node.querySelector("Year")?.textContent || "",
        price: textOf(node, ["BargainTerms Price", "Price", "price value"])
      }));
      return { platform, objects };
    }

    function normalizeRussianPhone(value = "") {
      const digits = String(value).replace(/\D/g, "").replace(/^8(?=\d{10}$)/, "7");
      return digits.length === 10 ? `7${digits}` : digits;
    }

    function buildCianXml(items = objects) {
      const body = items.map(item => {
        const layout = sourceLayoutPhoto(item);
        const branded = photoList(item).filter(isBrandedLayoutUrl);
        const photos = [
          ...(branded.length && layout ? [layout] : []),
          ...photoList(item).filter(url => url !== layout && !isBrandedLayoutUrl(url))
        ].filter(Boolean);
        const photoXml = photos.map((url, index) => `      <PhotoSchema>
        <FullUrl>${escapeXml(url)}</FullUrl>
        <IsDefault>${!branded.length && index === 0 && !layout ? 1 : 0}</IsDefault>
      </PhotoSchema>`).join("\n");
        return `  <object>
    <Category>newBuildingFlatSale</Category>
    <Description><![CDATA[${cdata(item.description || "")}]]></Description>
    <Address>${escapeXml(item.address || "")}</Address>
    <ExternalId>${escapeXml(item.externalId || "")}</ExternalId>
    <Phones>
      <PhoneSchema>
        <CountryCode>+7</CountryCode>
        <Number>${escapeXml(item.phone || "")}</Number>
      </PhoneSchema>
    </Phones>
    <TotalArea>${escapeXml(item.totalArea || "")}</TotalArea>
    <LayoutPhoto>
      <FullUrl>${escapeXml(branded[0] || layout)}</FullUrl>
      <IsDefault>${branded.length || layout ? 1 : 0}</IsDefault>
    </LayoutPhoto>
    <Photos>
${photoXml}
    </Photos>
    <FlatRoomsCount>${escapeXml(item.rooms || "")}</FlatRoomsCount>
    <IsApartments>${escapeXml(item.isApartments || "false")}</IsApartments>
    <FloorNumber>${escapeXml(item.floor || "")}</FloorNumber>
    <JKSchema>
      <Id>${escapeXml(item.complexId || "")}</Id>
      <Name>${escapeXml(item.complexName || "")}</Name>
      <House>
        <Id>${escapeXml(item.houseId || "")}</Id>
        <Name/>
        <Flat>
          <FlatNumber>${escapeXml(item.flatNumber || "")}</FlatNumber>
          <SectionNumber>${escapeXml(item.sectionNumber || "")}</SectionNumber>
        </Flat>
      </House>
      <Developer>${escapeXml(item.developer || "")}</Developer>
    </JKSchema>
    <LivingArea>${escapeXml(item.livingArea || "")}</LivingArea>
    <Decoration>${escapeXml(item.decoration || "preFine")}</Decoration>
    <Building>
      <Name>${escapeXml(item.buildingName || "")}</Name>
      <FloorsCount>${escapeXml(item.floorsCount || "")}</FloorsCount>
      <CeilingHeight>${escapeXml(item.ceilingHeight || "")}</CeilingHeight>
      <Deadline>
        <Quarter>${escapeXml(item.quarter || "first")}</Quarter>
        <Year>${escapeXml(item.year || "")}</Year>
        <IsComplete>false</IsComplete>
      </Deadline>
    </Building>
    <BargainTerms>
      <Price>${escapeXml(item.price || "")}</Price>
      <currency>rur</currency>
    </BargainTerms>
  </object>`;
      }).join("\n");
      return `<?xml version="1.0" encoding="UTF-8"?>\n<feed>\n  <feed_version>2</feed_version>\n${body}\n</feed>\n`;
    }

    function buildAvitoXml(items = objects) {
      const body = items.map(item => {
        const images = feedImageList(item).map(url => `      <Image url="${escapeXml(url)}"/>`).join("\n");
        const status = String(item.isApartments) === "true" ? "Апартаменты" : "Квартира";
        const decoration = {
          rough: "Черновая", preFine: "Предчистовая", fine: "Чистовая", without: "Без отделки",
          repair: "Ремонт", repairBeige: "Ремонт бежевый", repairGray: "Ремонт серый"
        }[item.decoration] || item.decoration || "";
        const contactPhone = String(item.phone || "").replace(/[^\d]/g, "").replace(/^8/, "7").replace(/^([^7])/, "7$1");
        const multiOptions = (tag, value) => {
          const options = String(value || "").split(",").map(option => option.trim()).filter(Boolean);
          return options.length ? `    <${tag}>\n${options.map(option => `      <Option>${escapeXml(option)}</Option>`).join("\n")}\n    </${tag}>` : "";
        };
        return `  <Ad>
    <Description><![CDATA[${cdata(item.description || "")}]]></Description>
    <Images>
${images}
    </Images>
    <Id>${escapeXml(item.externalId || "")}</Id>
    <ContactMethod>По телефону</ContactMethod>
    <ManagerName>Отдел продаж</ManagerName>
    <ContactPhone>+${escapeXml(contactPhone)}</ContactPhone>
    <Category>Квартиры</Category>
    <Address>${escapeXml(item.address || "")}</Address>
    ${item.latitude ? `<Latitude>${escapeXml(item.latitude)}</Latitude>` : ""}
    ${item.longitude ? `<Longitude>${escapeXml(item.longitude)}</Longitude>` : ""}
    <Price>${escapeXml(item.price || "")}</Price>
    <OperationType>Продам</OperationType>
${multiOptions("BalconyOrLoggiaMulti", item.balconyOrLoggia)}
    <MarketType>Новостройка</MarketType>
    <HouseType>${escapeXml(String(item.houseType || "").toLowerCase())}</HouseType>
    <Floor>${escapeXml(item.floor || "")}</Floor>
    <Floors>${escapeXml(item.floorsCount || "")}</Floors>
    <Rooms>${escapeXml(item.rooms || "")}</Rooms>
    <Square>${escapeXml(item.totalArea || "")}</Square>
    ${item.livingArea ? `<LivingSpace>${escapeXml(item.livingArea)}</LivingSpace>` : ""}
    ${item.kitchenArea ? `<KitchenSpace>${escapeXml(item.kitchenArea)}</KitchenSpace>` : ""}
    ${item.flatNumber ? `<ApartmentNumber>${escapeXml(item.flatNumber)}</ApartmentNumber>` : ""}
    <Status>${status}</Status>
${multiOptions("BathroomMulti", item.bathroomType)}
    ${item.ceilingHeight ? `<CeilingHeight>${escapeXml(item.ceilingHeight)}</CeilingHeight>` : ""}
    <NewDevelopmentId>${escapeXml(item.avitoNewDevelopmentId || "")}</NewDevelopmentId>
    ${item.avitoBuildingName ? `<DevelopmentsBuildingName>${escapeXml(item.avitoBuildingName)}</DevelopmentsBuildingName>` : ""}
    <PropertyRights>Застройщик</PropertyRights>
    <Decoration>${escapeXml(decoration)}</Decoration>
    <AdStatus>Free</AdStatus>
  </Ad>`;
      }).join("\n");
      return `<?xml version="1.0" encoding="UTF-8"?>\n<Ads formatVersion="3" target="Avito.ru">\n${body}\n</Ads>\n`;
    }

    function buildYandexXml(items = objects) {
      const body = items.map(item => {
        const images = feedImageList(item).map((url, index) => `    <image${index === 0 ? ' tag="plan"' : ""}>${escapeXml(url)}</image>`).join("\n");
        const readyQuarter = ({ first: 1, second: 2, third: 3, fourth: 4 })[item.quarter] || item.quarter || "";
        const currentYear = new Date().getFullYear();
        const buildingState = Number(item.year) < currentYear ? "hand-over" : "unfinished";
        return `  <offer internal-id="${escapeXml(item.externalId || "")}">
    <type>продажа</type>
    <property-type>жилая</property-type>
    <category>квартира</category>
    <creation-date>${new Date().toISOString()}</creation-date>
    <location>
      <country>Россия</country>
      <address>${escapeXml(item.address || "")}</address>
    </location>
    <sales-agent>
      <phone>+${escapeXml(normalizeRussianPhone(item.phone))}</phone>
      <organization>${escapeXml(item.developer || "")}</organization>
      <category>developer</category>
    </sales-agent>
    <deal-status>первичная продажа</deal-status>
    <price>
      <value>${escapeXml(item.price || "")}</value>
      <currency>RUR</currency>
    </price>
    <area>
      <value>${escapeXml(item.totalArea || "")}</value>
      <unit>кв. м</unit>
    </area>
    <living-space>
      <value>${escapeXml(item.livingArea || "")}</value>
      <unit>кв. м</unit>
    </living-space>
    <rooms>${escapeXml(item.rooms || "")}</rooms>
    <new-flat>1</new-flat>
    <floor>${escapeXml(item.floor || "")}</floor>
    <floors-total>${escapeXml(item.floorsCount || "")}</floors-total>
    <building-name>${escapeXml(item.complexName || "")}</building-name>
    <yandex-building-id>${escapeXml(item.complexId || "")}</yandex-building-id>
    <yandex-house-id>${escapeXml(item.houseId || "")}</yandex-house-id>
    <building-section>${escapeXml(item.sectionNumber || "")}</building-section>
    <building-state>${buildingState}</building-state>
    <ready-quarter>${escapeXml(readyQuarter)}</ready-quarter>
    <built-year>${escapeXml(item.year || "")}</built-year>
    <description><![CDATA[${cdata(item.description || "")}]]></description>
${images}
  </offer>`;
      }).join("\n");
      return `<?xml version="1.0" encoding="UTF-8"?>\n<realty-feed xmlns="http://webmaster.yandex.ru/schemas/feed/realty/2010-06">\n  <generation-date>${new Date().toISOString()}</generation-date>\n${body}\n</realty-feed>\n`;
    }

    function buildDomclickXml(items = objects) {
      const body = items.map(item => {
        const photos = feedImageList(item).map(url => `      <Photo>${escapeXml(url)}</Photo>`).join("\n");
        return `  <Offer>
    <ExternalId>${escapeXml(item.externalId || "")}</ExternalId>
    <ComplexName>${escapeXml(item.complexName || "")}</ComplexName>
    <Developer>${escapeXml(item.developer || "")}</Developer>
    <Address>${escapeXml(item.address || "")}</Address>
    <Phone>+${escapeXml(normalizeRussianPhone(item.phone))}</Phone>
    <Price>${escapeXml(item.price || "")}</Price>
    <Rooms>${escapeXml(item.rooms || "")}</Rooms>
    <TotalArea>${escapeXml(item.totalArea || "")}</TotalArea>
    <Floor>${escapeXml(item.floor || "")}</Floor>
    <FloorsTotal>${escapeXml(item.floorsCount || "")}</FloorsTotal>
    <Description><![CDATA[${cdata(item.description || "")}]]></Description>
    <Photos>
${photos}
    </Photos>
  </Offer>`;
      }).join("\n");
      return `<?xml version="1.0" encoding="UTF-8"?>\n<DomclickFeed>\n  <GeneratedAt>${new Date().toISOString()}</GeneratedAt>\n${body}\n</DomclickFeed>\n`;
    }

module.exports = { parseXmlFile, buildCianXml, buildAvitoXml, buildYandexXml, buildDomclickXml };
