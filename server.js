
const express = require("express");
const path = require("path");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";

app.use(express.json({ limit: "2mb" }));
app.use(express.static(__dirname, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith("index.html") || filePath.endsWith("service-worker.js") || filePath.endsWith("manifest.json")) {
      res.setHeader("Cache-Control", "no-cache");
    }
  }
}));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// API 狀態檢查
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    googleRoutesConfigured: Boolean(process.env.GOOGLE_MAPS_API_KEY),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    geminiModel: GEMINI_MODEL
  });
});

// Google Routes API
app.post("/api/routes", async (req, res) => {
  try {
    const {
      origin,
      destination,
      waypoint,
      mode = "car",
      language = "zh-TW",
      departureTime = null
    } = req.body || {};

    if (
      typeof origin !== "string" ||
      typeof destination !== "string" ||
      !origin.trim() ||
      !destination.trim()
    ) {
      return res.status(400).json({
        error: "請輸入起點和終點"
      });
    }

    if (
      origin.length > 300 ||
      destination.length > 300 ||
      (waypoint && String(waypoint).length > 300)
    ) {
      return res.status(400).json({
        error: "地點文字太長，請縮短後再試一次"
      });
    }

    const apiKey = process.env.GOOGLE_MAPS_API_KEY;

    // 大眾運輸必須使用真實路線服務；沒有金鑰時不可回傳虛構班次或票價。
    if (!apiKey) {
      if (mode === "transit") {
        return res.status(503).json({
          error: "尚未設定 GOOGLE_MAPS_API_KEY，無法查詢真實大眾運輸轉乘資料"
        });
      }
      return res.json({
        routes: createDemoRoutes(mode),
        source: "demo",
        trafficAware: false,
        message: "未設定 Google Routes API，請由前端使用替代路線服務"
      });
    }

    const travelModeMap = {
      car: "DRIVE",
      scooter: "TWO_WHEELER",
      transit: "TRANSIT",
      bike: "BICYCLE",
      walk: "WALK"
    };

    const travelMode = travelModeMap[mode] || "DRIVE";

    const requestBody = {
      origin: {
        address: origin.trim()
      },
      destination: {
        address: destination.trim()
      },
      travelMode,
      computeAlternativeRoutes: true,
      languageCode: language === "fil"
        ? "tl"
        : String(language || "zh-TW"),
      regionCode: "TW",
      units: "METRIC"
    };

    if (waypoint && String(waypoint).trim()) {
      requestBody.intermediates = [
        {
          address: String(waypoint).trim()
        }
      ];
    }

    if (mode === "transit") {
      const parsedDeparture = departureTime ? new Date(departureTime) : new Date();
      if (Number.isNaN(parsedDeparture.getTime())) {
        return res.status(400).json({ error: "出發時間格式無效" });
      }
      requestBody.departureTime = parsedDeparture.toISOString();
    }

    // 只有汽車與機車使用交通感知路線偏好
    if (mode === "car" || mode === "scooter") {
      requestBody.routingPreference = "TRAFFIC_AWARE";
    }

    const response = await fetch(
      "https://routes.googleapis.com/directions/v2:computeRoutes",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask":
            "routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.description,routes.legs.steps.travelMode,routes.legs.steps.distanceMeters,routes.legs.steps.navigationInstruction.instructions,routes.legs.steps.transitDetails.transitLine.name,routes.legs.steps.transitDetails.transitLine.vehicle.type,routes.legs.steps.transitDetails.transitLine.vehicle.name,routes.legs.steps.transitDetails.stopDetails.departureStop.name,routes.legs.steps.transitDetails.stopDetails.arrivalStop.name,routes.legs.steps.transitDetails.stopDetails.departureTime,routes.legs.steps.transitDetails.stopDetails.arrivalTime,routes.legs.steps.transitDetails.headsign,routes.legs.steps.transitDetails.stopCount"
        },
        body: JSON.stringify(requestBody)
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Google Routes API error:", data);

      return res.status(response.status).json({
        error:
          data.error?.message ||
          "Google Routes API 發生錯誤"
      });
    }

    const routes = (data.routes || []).map((route, index) => ({
      id: index + 1,
      encodedPolyline:
        route.polyline?.encodedPolyline || "",
      distanceMeters:
        Number(route.distanceMeters || 0),
      durationSeconds:
        parseDuration(route.duration),
      staticDurationSeconds:
        parseDuration(route.staticDuration),
      description:
        route.description || `Route ${index + 1}`,
      transitSteps: (route.legs || []).flatMap(leg => leg.steps || []).map(step => {
        const td = step.transitDetails;
        if (td) return {
          kind: "transit",
          type: td.transitLine?.vehicle?.type || "TRANSIT",
          line: td.transitLine?.name || "大眾運輸",
          vehicleName: td.transitLine?.vehicle?.name || "",
          from: td.stopDetails?.departureStop?.name || "上車站",
          to: td.stopDetails?.arrivalStop?.name || "下車站",
          departureTime: td.stopDetails?.departureTime || null,
          arrivalTime: td.stopDetails?.arrivalTime || null,
          headsign: td.headsign || "",
          stopCount: Number(td.stopCount || 0)
        };
        return {
          kind: "walk",
          type: step.travelMode || "WALK",
          distanceMeters: Number(step.distanceMeters || 0),
          durationSeconds: 0,
          instruction: step.navigationInstruction?.instructions || "步行接駁"
        };
      })
    })).map(route => {
      const transitSteps = route.transitSteps || [];
      const transitLegs = transitSteps.filter(step => step.kind === "transit");
      return {
        ...route,
        transferCount: Math.max(0, transitLegs.length - 1),
        transitLegCount: transitLegs.length,
        fare: null,
        fareSource: "not-provided-by-routes-api"
      };
    });

    if (!routes.length) {
      return res.status(404).json({
        error: "Google Routes API 沒有找到可用路線"
      });
    }

    res.json({
      routes,
      source: "google",
      trafficAware:
        mode === "car" || mode === "scooter",
      departureTime: mode === "transit" ? requestBody.departureTime : null,
      generatedAt: new Date().toISOString()
    });

  } catch (error) {
    console.error("Routes API error:", error);

    res.status(500).json({
      error: "路線服務發生錯誤",
      message: error.message
    });
  }
});

// Gemini AI 路線分析
app.post("/api/recommend", async (req, res) => {
  try {
    const {
      routes,
      preference = "AI balanced",
      origin = "",
      destination = "",
      mode = "car",
      trafficAware = false,
      source = "osrm",
      userMode = "student",
      language = "zh-TW",
      languageName = "繁體中文",
      profile = null
    } = req.body || {};

    const geminiKey = process.env.GEMINI_API_KEY;

    if (!geminiKey) {
      return res.status(503).json({
        error: "尚未設定 GEMINI_API_KEY"
      });
    }

    if (!Array.isArray(routes) || routes.length === 0) {
      return res.status(400).json({
        error: "沒有可供 AI 分析的路線資料"
      });
    }

    if (!["google", "osrm"].includes(source)) {
      return res.status(400).json({
        error: "目前的資料來源不是可分析的道路路線資料"
      });
    }

    const validModes = [
      "car",
      "scooter",
      "transit",
      "bike",
      "walk"
    ];

    const safeMode = validModes.includes(mode)
      ? mode
      : "car";

    // 整理路線資料，避免傳入不必要的內容
    const routeFacts = routes.map((route, index) => {
      const duration = Number(route.durationSeconds || 0);
      const staticDuration = Number(
        route.staticDurationSeconds || 0
      );

      const distance = Number(
        route.distanceMeters || 0
      );

      return {
        routeId: Number(route.id || index + 1),
        routeName: String(
          route.description || `Route ${index + 1}`
        ).slice(0, 150),

        distanceKm: Number(
          (distance / 1000).toFixed(2)
        ),

        durationMinutes: Number(
          (duration / 60).toFixed(1)
        ),

        normalDurationMinutes: staticDuration
          ? Number(
              (staticDuration / 60).toFixed(1)
            )
          : null,

        estimatedTrafficDelayMinutes:
          source === "google" &&
          trafficAware &&
          staticDuration
            ? Number(
                Math.max(
                  0,
                  (duration - staticDuration) / 60
                ).toFixed(1)
              )
            : null
      };
    });

    const sourceDescription =
      source === "google"
        ? "Google Routes API"
        : "OpenStreetMap OSRM 路線服務";

    const trafficDescription =
      source === "google" && trafficAware
        ? "Google Routes API 使用 TRAFFIC_AWARE，但不代表取得所有即時道路事件。"
        : "沒有可確認的即時車流資料，路線時間只能視為服務估算值。";

    const userModeDescription = {
      student:
        "學生：重視預算、經濟性與大眾運輸。",
      worker:
        "上班族：重視抵達時間與通勤效率。",
      foreigner:
        "外籍人士：使用簡單、清楚的語句，解釋交通方式與路線。"
    };

    const prompt = `
You are an AI smart traffic route analysis assistant.

IMPORTANT LANGUAGE REQUIREMENT:
Write the entire answer in ${languageName}.
Language code: ${language}

Do not answer in Traditional Chinese unless the requested language is Traditional Chinese.
Do not mix languages unnecessarily.
Use clear and natural wording.

ROUTE INFORMATION

Origin: ${origin || "Not provided"}
Destination: ${destination || "Not provided"}
Transport mode: ${safeMode}
User preference: ${preference}
User mode: ${userMode}
User profile: ${JSON.stringify(profile || {})}
Data source: ${sourceDescription}
Traffic information: ${trafficDescription}

Route data:
${JSON.stringify(routeFacts, null, 2)}

USER MODE GUIDANCE:
${userModeDescription[userMode] || userModeDescription.student}

ANALYSIS RULES:

1. Recommend exactly one route from the provided route IDs.
2. Never invent a route ID.
3. If the preference is fastest, prioritize shorter travel time.
4. If the preference is cheapest, prioritize lower estimated cost only if cost data is provided. Otherwise explain the limitation.
5. If the preference is eco-friendly, use route distance as a limited reference only. Do not claim exact carbon emissions.
6. If the preference is safety, do not invent accident statistics, road safety ratings, or incident information.
7. Do not invent traffic lights, road closures, accidents, construction, parking availability, or live traffic conditions.
8. Do not describe estimated data as measured data.
9. If the source is OSRM, clearly state that the route time is an estimate and that real-time traffic information is not available.
10. Explain the advantages and limitations of the recommended route.
11. Keep the answer understandable for an ordinary traveler.
12. Return all text fields in ${languageName}.

Return a valid JSON object matching the required response schema.
`;

    const schema = {
      type: "OBJECT",
      properties: {
        recommendedRouteId: {
          type: "INTEGER",
          description: "ID of the recommended route"
        },
        recommendation: {
          type: "STRING",
          description: "Recommendation and reasons"
        },
        trafficAssessment: {
          type: "STRING",
          description: "Traffic assessment and data limitations"
        },
        alternativeAnalysis: {
          type: "STRING",
          description: "Comparison with alternative routes"
        }
      },
      required: [
        "recommendedRouteId",
        "recommendation",
        "trafficAssessment",
        "alternativeAnalysis"
      ],
      propertyOrdering: [
        "recommendedRouteId",
        "recommendation",
        "trafficAssessment",
        "alternativeAnalysis"
      ]
    };

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiKey
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: prompt
                }
              ]
            }
          ],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema,
            temperature: 0.3
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Gemini API error:", data);

      return res.status(response.status).json({
        error:
          data.error?.message ||
          "Gemini API 發生錯誤"
      });
    }

    const responseText = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!responseText) {
      return res.status(502).json({
        error: "Gemini 沒有回傳可用的分析內容"
      });
    }

    let analysis;

    try {
      analysis = JSON.parse(responseText);
    } catch (error) {
      console.error("Gemini JSON parse error:", responseText);

      return res.status(502).json({
        error: "Gemini 回傳格式無法解析"
      });
    }

    const validIds = new Set(
      routeFacts.map(route => route.routeId)
    );

    if (
      !validIds.has(
        Number(analysis.recommendedRouteId)
      )
    ) {
      analysis.recommendedRouteId =
        routeFacts[0].routeId;
    }

    const recommendationParts = [
      analysis.recommendation,
      analysis.trafficAssessment,
      analysis.alternativeAnalysis
    ].filter(Boolean);

    res.json({
      recommendedRouteId:
        Number(analysis.recommendedRouteId),

      recommendation:
        recommendationParts.join("\n\n"),

      trafficAssessment:
        analysis.trafficAssessment || "",

      alternativeAnalysis:
        analysis.alternativeAnalysis || "",

      model: GEMINI_MODEL,
      language,
      languageName,
      source,
      analyzedAt: new Date().toISOString()
    });

  } catch (error) {
    console.error("Gemini recommendation error:", error);

    res.status(500).json({
      error: "Gemini AI 發生錯誤",
      message: error.message
    });
  }
});

// 展示用資料：只作為測試，不代表真實道路路線
function createDemoRoutes(mode) {
  const baseTime = {
    car: 32 * 60,
    scooter: 25 * 60,
    transit: 48 * 60,
    bike: 65 * 60,
    walk: 105 * 60
  };

  const time = baseTime[mode] || baseTime.car;

  return [
    {
      id: 1,
      encodedPolyline: "",
      distanceMeters: 18000,
      durationSeconds: time,
      staticDurationSeconds: 0,
      description: "Demo route 1"
    },
    {
      id: 2,
      encodedPolyline: "",
      distanceMeters: 19500,
      durationSeconds: time + 7 * 60,
      staticDurationSeconds: 0,
      description: "Demo route 2"
    },
    {
      id: 3,
      encodedPolyline: "",
      distanceMeters: 22000,
      durationSeconds: time + 15 * 60,
      staticDurationSeconds: 0,
      description: "Demo route 3"
    }
  ];
}

// 解析 Google API 時間格式，例如 120s
function parseDuration(duration) {
  if (!duration) return 0;

  if (typeof duration === "number") {
    return duration;
  }

  const match = String(duration).match(/([\d.]+)s/);

  return match
    ? Math.round(Number(match[1]))
    : 0;
}

// 啟動網站
app.listen(PORT, () => {
  console.log("");
  console.log("=================================");
  console.log(" AI 智慧交通互動地圖");
  console.log("=================================");
  console.log(`網站：http://localhost:${PORT}`);

  console.log(
    `Google Routes API：${
      process.env.GOOGLE_MAPS_API_KEY
        ? "已設定"
        : "未設定（將使用前端替代路線服務）"
    }`
  );

  console.log(
    `Gemini API：${
      process.env.GEMINI_API_KEY
        ? "已設定"
        : "未設定"
    }`
  );

  console.log(`Gemini 模型：${GEMINI_MODEL}`);
  console.log("=================================");
});
