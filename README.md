# LiveDrop: overlay en vivo para OBS (alternativa ligera a VDO.Ninja)

Envía memes, videos, imágenes/GIFs, audios y textos al OBS del streamer, y contrólalos en vivo
(mover, redimensionar, mostrar/ocultar, mute, volumen, play/pausa, bucle y orden de capas) sin tocar OBS.

| Archivo | Para qué sirve |
|---|---|
| `index.html` | Estructura de las 3 vistas (inicio, moderador, OBS) |
| `style.css` | Estilos y vista OBS transparente |
| `app.js` | Lógica: Firebase, sincronización, drag & resize, panel |
| `config.js` | **El único archivo que editas**: tus credenciales de Firebase |
| `database.rules.json` | Reglas de seguridad (solo quien tiene la clave edita) |

---

## Guía rápida (5 pasos)

**1. Crea el proyecto en Firebase (gratis, plan Spark)**
Entra a <https://console.firebase.google.com> → *Agregar proyecto* (puedes desactivar Analytics).
Luego ve a *Compilación → Realtime Database → Crear base de datos* (en modo bloqueado).
En la pestaña **Reglas**, pega el contenido de `database.rules.json` y pulsa **Publicar**.

**2. Activa el inicio de sesión anónimo**
*Compilación → Authentication → Comenzar → Método de acceso → Anónimo → Habilitar*.
Lo usa el panel del moderador para validar la clave de sala. El streamer no necesita iniciar sesión.

**3. Pega tus credenciales**
*⚙ Configuración del proyecto → Tus apps → icono `</>` (Web)* → registra la app → copia el objeto
`firebaseConfig` y pégalo en `config.js`. Revisa que incluya `databaseURL`; si no aparece, cópiala desde
la página de Realtime Database.

**4. Súbelo gratis**
- **GitHub Pages:** crea un repositorio, sube todos los archivos de la carpeta y ve a *Settings → Pages → Deploy from branch → main / (root)*.
  Tu URL será `https://TU_USUARIO.github.io/TU_REPO/`.
- **Vercel:** *Add New → Project*, importa el repo, elige *Framework: Other* y pulsa Deploy. No necesita build.

**5. Las URLs**
- **Tú (moderador):** `https://TU_SITIO/?view=mod&room=misala&key=TU_CLAVE`
  (o abre `https://TU_SITIO/` y llena el formulario). La primera vez que entras a una sala nueva, la clave que uses queda fijada.
- **Streamer (OBS):** `https://TU_SITIO/?view=obs&room=misala` (sin clave, solo lectura).
  En OBS: *Fuentes → + → Navegador* → pega la URL → **Ancho 1920, Alto 1080** → marca **"Controlar audio mediante OBS"**
  y deja **desmarcado** "Apagar la fuente cuando no esté visible".

---

## Uso del panel

- **Lienzo:** arrastra para mover y usa las esquinas para redimensionar. Las imágenes y los videos mantienen su proporción
  (con `Shift` el tamaño es libre). El imán se pega a los bordes y al centro (`Alt` lo desactiva).
- **Modo estudio (🎬):** a la izquierda está el **BORRADOR**, una escena de prueba que no sale en el stream, y a la derecha **EN VIVO**.
  Pruebas tus memes en el borrador y, cuando quieras, **arrastras el elemento y lo sueltas en el lienzo EN VIVO** donde quieras que aparezca
  (o pulsas 📤 en Capas, o `Ctrl+Enter` con el elemento seleccionado). Aparece en OBS con fundido. Si ya estaba en vivo, se desliza a la nueva posición.
  Con las pestañas *Editar borrador / Editar en vivo* puedes tocar el vivo directamente.
- **✨ Fundido:** con la casilla activada, todo lo que muestras u ocultas aparece y desaparece suavemente en OBS.
  Con las pestañas *Editar borrador / Editar en vivo* puedes tocar el vivo directamente si lo necesitas.
- **Deshacer / Rehacer:** `Ctrl+Z` y `Ctrl+Y` (o los botones ↶ ↷), también después de borrar algo o mandarlo al vivo.
- **Atajos:** flechas para mover (`Shift` ×10) · `H` mostrar/ocultar · `Supr` eliminar · `Ctrl+D` duplicar · `Esc` dos veces oculta TODO (botón de pánico).
- **Mostrar** un video o audio lo reproduce desde el inicio. **Ocultar al terminar** lo quita solo cuando acaba (útil para memes).
- **🎧 Escuchar preview:** por defecto la vista previa está en silencio para que no escuches el audio dos veces.

## Notas

- **URLs directas:** deben terminar en el archivo (`.mp4`, `.webm`, `.gif`, `.mp3`…). Los enlaces de páginas de YouTube o TikTok no sirven.
  Los links de Discord CDN caducan.
- **Subir archivos locales:** en modo gratuito se guardan dentro de Realtime Database (máx. ~7 MB por archivo;
  la capa gratuita incluye 1 GB guardado). Para archivos más grandes, usa una URL directa o Firebase Storage.
- **Firebase Storage (opcional):** desde 2024 exige el plan **Blaze** (pide tarjeta, aunque mantiene una capa sin costo).
  Si lo activas, pon `USE_FIREBASE_STORAGE = true` en `config.js` y usa estas reglas de Storage:

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /rooms/{room}/{allPaths=**} {
      allow read: if true;
      allow create, update: if request.auth != null && request.resource.size < 50 * 1024 * 1024;
      allow delete: if request.auth != null;
    }
  }
}
```

- **Autoplay:** OBS reproduce audio automáticamente. Si abres la vista OBS en un navegador normal y bloquea el sonido,
  el video sigue en silencio y aparece un aviso: haz clic una vez y se activa el audio.
- **Seguridad:** la clave de cada sala se guarda en `secrets/` (nadie puede leerla). Solo los usuarios que la validaron
  pueden escribir en `rooms/{sala}`, y la vista OBS solo lee.
