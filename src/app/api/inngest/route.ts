/**
 * Endpoint de Inngest — Next.js route handler.
 *
 * Sirve como puente entre el servidor de Inngest (cloud o Dev Server local)
 * y las funciones del sistema. Inngest llama a este endpoint para:
 * - Descubrir las funciones registradas (GET — introspección).
 * - Disparar ejecuciones (POST).
 * - Verificar liveness (PUT).
 *
 * Para añadir una nueva función de Inngest al sistema: importarla aquí y
 * agregarla al array `funciones`. Ese es el único cambio necesario — el
 * cliente Inngest y la ruta no necesitan saber nada más.
 *
 * Variables de entorno requeridas (ver .env.example):
 * - INNGEST_EVENT_KEY   — para publicar eventos desde el servidor.
 * - INNGEST_SIGNING_KEY — para validar que las peticiones vienen de Inngest.
 *   En desarrollo local con el Dev Server puede omitirse.
 *
 * NUNCA loguear el valor de estas variables.
 */

import { serve } from "inngest/next";
import { inngest } from "@/lib/inngest/cliente";

// Jobs de Mercado Libre
import { jobRefrescarTokens } from "@/modules/integraciones/ml/jobs/refrescar-tokens";
import { jobSondeoSaludConexiones } from "@/modules/integraciones/ml/jobs/sondeo-salud";
import { jobProcesarShipmentActualizado } from "@/modules/integraciones/ml/jobs/procesar-shipment";
import { jobPollingEstadosPedidos } from "@/modules/integraciones/ml/jobs/polling-estados";
import { jobEjecutarBackfill } from "@/modules/integraciones/ml/jobs/ejecutar-backfill";
// Ingesta continua de pedidos Flex: cron de respaldo (cada 30 min, 06:00–23:00
// Santiago) + sincronización manual por conexión. Cierra el bloqueador raíz
// "un pedido Flex nuevo no entra al sistema solo".
import {
  jobIngestaPedidosMl,
  jobSincronizarConexionMl,
} from "@/modules/integraciones/ml/jobs/ingesta-pedidos-ml";
// Barrido hacia atrás del `ml_order_id` (por evento, no por cron: es un trabajo
// que se agota). Ver el encabezado del archivo.
import { jobRellenarOrderIdMl } from "@/modules/integraciones/ml/jobs/rellenar-order-id";

// Jobs de Shopify (segunda fuente de pedidos). Cada 15 min y no cada 30 como
// ML: aquí NO hay webhook de respaldo — los webhooks de Shopify exigirían que el
// seller pegue un segundo secreto (la API secret key de su custom app) y
// quedaron fuera de la v1, así que el cron es la única puerta de entrada.
import {
  jobIngestaPedidosShopify,
  jobSincronizarConexionShopify,
} from "@/modules/integraciones/shopify/jobs/ingesta-pedidos-shopify";
// Escritura de vuelta a Shopify al entregar: crea el Fulfillment con tracking
// de Rutax, lo que dispara la notificación nativa de Shopify al comprador.
// Consume el evento source-neutral `operacion/pedido.estado-terminal`.
import { jobMarcarCumplidoShopify } from "@/modules/integraciones/shopify/jobs/marcar-cumplido-shopify";

// Jobs de geocoding (F4 — ingesta → coordenadas + cobertura)
import { jobGeocodificarPedido } from "@/modules/integraciones/geocoding/jobs/geocodificar-pedido";

// Jobs de notificaciones
import { jobNotificacionConexionCaida } from "@/modules/integraciones/notificaciones/conexion-caida";
// Envío por WhatsApp. Vive en un job y no en el request que lo dispara por dos
// razones: el backoff ante un 429 de Meta lo pone Inngest gratis, y un aviso
// caído no puede tumbar la operación que lo generó (un retiro ya cerrado no se
// deshace porque la Cloud API esté caída).
import { jobEnviarWhatsApp } from "@/modules/integraciones/notificaciones/whatsapp/jobs/enviar-whatsapp";

// Conversación por WhatsApp (consulta de estado del seller). Consume
// `whatsapp/mensaje.recibido`, publicado por el webhook SOLO cuando
// `pideBaja === false`. Vive en `conversacion`, no en `integraciones`: el
// webhook publica el hecho, este módulo decide qué responder.
import { jobResponderMensajeWhatsApp } from "@/modules/conversacion/jobs/responder-mensaje";
// Borra a los 90 dias el texto que escriben los sellers (dato personal). La
// funcion de base existia y nadie la llamaba: este job es el escritor que
// faltaba.
import { jobPurgarTextoEntrantesWhatsApp } from "@/modules/conversacion/jobs/purgar-texto-entrantes";

// Jobs de operación
import { jobNotificacionIncidenciasSinGestion } from "@/modules/operacion/jobs/notificacion-incidencias-sin-gestion";
import { jobPurgarEvidencias } from "@/modules/operacion/jobs/purgar-evidencias";
import { jobPurgarQrRetiro } from "@/modules/operacion/jobs/purgar-qr-retiro";
// Retención del punto de término del conductor (dónde vive). Se entrega junto
// con la tabla, no después: el molde que se retiró el 2026-08-14 falló
// exactamente por no tener este job.
import { jobPurgarPuntoTermino } from "@/modules/operacion/jobs/purgar-punto-termino";
// Consumidor de `operacion/pedido.cancelado-en-ml`: `integraciones` DETECTA la
// cancelación en ML y avisa; este job es el que aplica estado, incidencia y el
// cierre del cabo de dinero. Sin registrarlo, el evento no tendría quién lo
// escuche y la cancelación se quedaría a mitad de camino.
import { jobProcesarCancelacionMl } from "@/modules/operacion/jobs/procesar-cancelacion-ml";
// Consumidor de `operacion/pedido.cancelado-en-fuente` (Shopify hoy, cualquier
// fuente con escritura de vuelta mañana). Comparte núcleo con el de arriba
// (`cancelacion-fuente-compartida.ts`) — sin registrarlo, una cancelación en
// Shopify se quedaba solo en el log del cron y el pedido seguía vivo en Rutax.
import { jobProcesarCancelacionFuente } from "@/modules/operacion/jobs/procesar-cancelacion-fuente";

// Jobs de Dinero (Fase C — motor entrega→dinero)
import { jobGenerarLineas } from "@/modules/dinero/jobs/generar-lineas";
import { jobCerrarPeriodo } from "@/modules/dinero/jobs/cerrar-periodo";
import { jobEmitirDtePeriodo } from "@/modules/dinero/jobs/emitir-dte-periodo";
import { jobGenerarLiquidacionConductor } from "@/modules/dinero/jobs/generar-liquidacion-conductor";
import { jobPollingEstadoDte } from "@/modules/dinero/jobs/polling-estado-dte";
import { jobConciliarPeriodo } from "@/modules/dinero/jobs/conciliar-periodo";
import { jobAlertaFoliosProximos } from "@/modules/dinero/jobs/alerta-folios-proximos";
import { jobAlertaCertificadoPorVencer } from "@/modules/identidad/jobs/alerta-certificado-por-vencer";
import { jobConciliarPago } from "@/modules/dinero/jobs/conciliar-pago";
import { jobAlertaMorosidad } from "@/modules/dinero/jobs/alerta-morosidad";
import { jobEmitirNotaCredito } from "@/modules/dinero/jobs/emitir-nota-credito";
import { jobConciliarTresFuentes } from "@/modules/dinero/jobs/conciliar-tres-fuentes";
// Jobs de payouts a conductores (F19, Bloque 3 — dinero saliente)
import { jobEjecutarPayout } from "@/modules/dinero/jobs/ejecutar-payout";
import { jobConsultarEstadoPayout } from "@/modules/dinero/jobs/consultar-estado-payout";
// Jobs F19/Fase 3 — confirmación instantánea de payouts por webhook Fintoc
import { jobAplicarActualizacionPayout } from "@/modules/dinero/jobs/aplicar-actualizacion-payout";
import { jobConciliarPayoutConfirmado } from "@/modules/dinero/jobs/conciliar-payout-confirmado";
import { jobGenerarLineaRetiro } from "@/modules/dinero/jobs/generar-linea-retiro";

// Jobs de Plataforma (backstage Rutax — suscripciones de couriers)
import { jobGenerarPeriodosSuscripcion } from "@/modules/plataforma/jobs/generar-periodos";
// Aplica downgrades de plan diferidos (F2, item I) — cron 05:00, antes de generar-periodos (06:00)
import { jobAplicarCambiosPlan } from "@/modules/plataforma/jobs/aplicar-cambios-plan";
// Watchdog de salud del sistema (telemetría de crons + backlog + integridad) — QW3/QW6
// import { jobVerificarSalud } from "@/modules/plataforma/jobs/verificar-salud"; // pausado, ver más abajo
// Morosidad de suscripción — marca períodos vencidos + alerta (item 2)
import { jobMarcarMorosidad } from "@/modules/plataforma/jobs/marcar-morosidad";
// Auto-cobro de período por mandato Fintoc (F1-E)
import { jobCobrarPeriodoAuto } from "@/modules/plataforma/jobs/cobrar-periodo-auto";
// F2 "Ola 3" ítem F — dunning: reintento de auto-cobro de períodos vencidos + escalamiento
import { jobReintentarCobroVencido } from "@/modules/plataforma/jobs/reintentar-cobro-vencido";
// F2 "Ola 3" ítem E — ciclo de vida del trial: alerta por-vencer + trial vencido sin pago
import { jobVigilarTrials } from "@/modules/plataforma/jobs/vigilar-trials";
// F2 "Ola 3" ítem M — notificaciones de plataforma por email al courier
import { jobNotificarPagoConfirmado } from "@/modules/plataforma/jobs/notificar-pago-confirmado";
import { jobNotificarCobroFallido } from "@/modules/plataforma/jobs/notificar-cobro-fallido";
import { jobNotificarTrialPorVencer } from "@/modules/plataforma/jobs/notificar-trial-por-vencer";
import { jobNotificarSuscripcionCreada } from "@/modules/plataforma/jobs/notificar-suscripcion-creada";
import { jobNotificarPlanCambiado } from "@/modules/plataforma/jobs/notificar-plan-cambiado";
// F3 · Gap 7 — comunicaciones de Rutax a los couriers (banner in-app + broadcast email opcional)
import { jobNotificarComunicacion } from "@/modules/plataforma/jobs/notificar-comunicacion";

// Jobs F23 — API pública y webhooks salientes
import { jobEntregarWebhook } from "@/modules/integraciones/api-publica/jobs/entregar-webhook";
// Jobs de contexto — Torre de control (anticipación operativa)
import { jobSincronizarCalendario } from "@/modules/contexto/jobs/sincronizar-calendario";

/**
 * Array de todas las funciones de Inngest del sistema.
 * Se pasa completo al `serve()` para que el servidor de Inngest las conozca.
 */
const funciones = [
  // Jobs ML (Fase B)
  jobRefrescarTokens,
  jobSondeoSaludConexiones,
  jobProcesarShipmentActualizado,
  jobPollingEstadosPedidos,
  jobEjecutarBackfill,
  // Ingesta continua Flex (webhook + cron de respaldo + botón manual)
  jobIngestaPedidosMl,
  jobSincronizarConexionMl,
  // Relleno del id de orden de ML en pedidos que entraron por webhook
  jobRellenarOrderIdMl,
  // Ingesta Shopify (cron cada 15 min + botón "Sincronizar ahora"). Misma
  // rutina para los dos: no hay camino manual que pueda divergir del automático.
  jobIngestaPedidosShopify,
  jobSincronizarConexionShopify,
  // Cumplimiento (Fulfillment) al entregar un pedido Shopify — evento
  // operacion/pedido.estado-terminal
  jobMarcarCumplidoShopify,
  // Jobs de geocoding (F4)
  jobGeocodificarPedido,
  jobNotificacionConexionCaida,
  jobEnviarWhatsApp,
  jobResponderMensajeWhatsApp,
  jobPurgarTextoEntrantesWhatsApp,
  // Jobs de operación
  jobNotificacionIncidenciasSinGestion,
  jobPurgarEvidencias,
  // Etapa 10 — el string del QR muere en estado terminal (+48 h de gracia).
  jobPurgarQrRetiro,
  jobPurgarPuntoTermino,
  // Cancelación detectada en ML → estado + incidencia + cabo de dinero
  jobProcesarCancelacionMl,
  // Cancelación detectada en una fuente externa (Shopify) → mismo tratamiento
  jobProcesarCancelacionFuente,
  // Jobs Dinero (Fase C)
  jobGenerarLineas,
  jobCerrarPeriodo,
  jobEmitirDtePeriodo,
  jobGenerarLiquidacionConductor,
  jobPollingEstadoDte,
  jobConciliarPeriodo,
  jobAlertaFoliosProximos,
  jobAlertaCertificadoPorVencer,
  // Jobs de cobranza (capa "pagado" — Fintoc)
  jobConciliarPago,
  jobAlertaMorosidad,
  // Notas de crédito (RF-038 — anulación total)
  jobEmitirNotaCredito,
  // Job C7: conciliación de 3 fuentes (F17, Bloque 3) — cron 02:30
  jobConciliarTresFuentes,
  // Jobs F19: payouts a conductores (Bloque 3 — dinero saliente)
  jobEjecutarPayout,
  jobConsultarEstadoPayout,
  // Jobs F19/Fase 3: confirmación instantánea de payouts por webhook Fintoc
  jobAplicarActualizacionPayout,
  jobConciliarPayoutConfirmado,
  // C8 — la linea de liquidacion por visita a bodega (etapa 8).
  jobGenerarLineaRetiro,
  // Jobs Plataforma — suscripciones de couriers a Rutax (backstage financiero)
  jobGenerarPeriodosSuscripcion,
  jobAplicarCambiosPlan,
  // PAUSADO (2026-11-30): el watchdog `plataforma/verificarSalud` llenaba Sentry de
  // ruido mientras el sistema no está productivo. Para reactivarlo: descomentar el
  // import de arriba y esta línea (Inngest lo vuelve a registrar al sincronizar).
  // jobVerificarSalud,
  // Morosidad de suscripción — marca períodos vencidos + alerta (cron diario 08:00)
  jobMarcarMorosidad,
  // Auto-cobro de período por mandato Fintoc (F1-E) — evento plataforma/suscripcion.periodo-generado
  jobCobrarPeriodoAuto,
  // F2 "Ola 3" ítem F — dunning: reintento de auto-cobro + escalamiento (cron diario 08:30)
  jobReintentarCobroVencido,
  // F2 "Ola 3" ítem E — ciclo de vida del trial (cron diario 11:00)
  jobVigilarTrials,
  // F2 "Ola 3" ítem M — notificaciones de plataforma por email al courier
  jobNotificarPagoConfirmado,
  jobNotificarCobroFallido,
  jobNotificarTrialPorVencer,
  jobNotificarSuscripcionCreada,
  jobNotificarPlanCambiado,
  // F3 · Gap 7 — broadcast por email de comunicaciones de Rutax a los couriers
  jobNotificarComunicacion,
  // Jobs F23 — entrega de webhooks salientes (cron cada 2 min)
  jobEntregarWebhook,
  // Torre de control. Queda UN job: el calendario comercial, que alimenta las
  // olas entrantes. Cron desplazado fuera de la hora en punto — el repo ya tiene
  // un cluster en 02:00–02:30 y 05:00–06:00.
  //
  // Eran cinco. El rediseño v2 retiró `jobRefrescarClima`, `jobRefrescarAire`,
  // `jobRiesgoBarrido` y `jobRiesgoRecalcularTenant`: la Torre dejó de tener un
  // puntaje de riesgo que precalcular cada 15 minutos y pasó a leer la carga en
  // vivo desde `operacion`. Ver `docs/torre-de-control/alcance-v2.md` §5.2.
  jobSincronizarCalendario,
];

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: funciones,
});
