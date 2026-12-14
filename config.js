/* =====================================================================
 *  LiveDrop · CONFIGURACIÓN  (este es el ÚNICO archivo que debes editar)
 * =====================================================================
 *
 *  1) Firebase Console → tu proyecto → ⚙ Configuración del proyecto
 *     → "Tus apps" → icono </> (Web) → copia el objeto firebaseConfig.
 *  2) Pega tus valores abajo, reemplazando TODO lo que dice "PEGA_...".
 *  3) IMPORTANTE: "databaseURL" debe existir. Si no aparece en el snippet,
 *     créala en "Realtime Database" y copia la URL que te muestra
 *     (ej: https://mi-proyecto-default-rtdb.firebaseio.com).
 *
 *  Estas claves NO son secretas: la seguridad la dan las reglas
 *  (database.rules.json) + la clave de sala.
 * ===================================================================== */

export const firebaseConfig = {
  apiKey:            "AIzaSyB8AmJQARjCUX9AJFdiQW3iUdOjjCWTSRM",
  authDomain:        "livedrop-overlay.firebaseapp.com",
  databaseURL:       "https://livedrop-overlay-default-rtdb.firebaseio.com",
  projectId:         "livedrop-overlay",
  storageBucket:     "livedrop-overlay.firebasestorage.app",
  messagingSenderId: "507484742355",
  appId:             "1:507484742355:web:8dbfe9186ed86302c62a26"
};

/* ---------------------------------------------------------------------
 *  SUBIDA DE ARCHIVOS LOCALES
 *  - false (recomendado, 100% gratis): los archivos se convierten y se
 *    guardan directo en Realtime Database. Límite: MAX_INLINE_MB por archivo.
 *  - true: usa Firebase Storage (archivos grandes). OJO: Storage exige
 *    activar el plan Blaze (sigue teniendo capa gratuita, pero pide tarjeta).
 *    Si la subida a Storage falla, la app intenta automáticamente el modo inline.
 * --------------------------------------------------------------------- */
export const USE_FIREBASE_STORAGE = false;
export const MAX_INLINE_MB = 7;          // máx. ~7 MB (límite de Realtime Database)
export const MAX_STORAGE_MB = 50;        // solo si usas Storage
