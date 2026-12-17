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
| `lib/piper/` | Motor de voz IA (Piper TTS, MIT) — súbelo con la carpeta |
| `fish-proxy-worker.js` | (Opcional) intermediario gratuito para Fish Audio en Cloudflare Workers |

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
- **Tres áreas (como OBS):**
  - **Escena** (rectángulo rojo): lo que ve el streamer.
  - **Zona de espera** (columna izquierda): se ordena sola y sin encimarse. **Ver espera: 🔲 Iconos** muestra miniaturas
    iguales (su tamaño real no cambia; edítalo con W/H en Propiedades). **📐 Tamaño real** muestra cada uno con su tamaño
    y permite redimensionarlo ahí mismo con las esquinas.
  - **Zona libre** (el resto del área gris): lo que sueltas ahí **se queda donde lo pusiste**; el streamer no lo ve.
  - Lo nuevo entra a la zona de espera (o directo a la escena si marcas la opción).
  - **↩️ Regresar a la espera** (en Capas o en Propiedades) lo devuelve a la cola con sus últimas dimensiones.
  - Al soltar manda el centro: dentro del rectángulo = escena · en la columna izquierda = espera · en otro lado = zona libre.
  - Lo **oculto** (🚫) dentro de la escena o en la zona libre se ve tenue con la etiqueta OCULTO; en la espera no se dibuja.
- **Mover la escena:** arrastra la **pestaña roja** que está encima del rectángulo para ubicar la escena donde quieras en el área de trabajo (solo cambia tu vista: sigue siendo 1920×1080 y el stream no cambia). **📍 Fijar** la bloquea; doble clic en la pestaña la devuelve a su lugar.
- **Línea divisoria movible:** la línea punteada con la manija ⋮ entre la zona de espera y el resto se arrastra para hacer la espera más ancha o angosta (se recuerda).
- **Área de trabajo con scroll y zoom (como OBS):** alrededor de la escena hay mucho espacio libre. La escena del streamer sigue siendo 1920×1080.
  `Ctrl + rueda` = zoom hacia el cursor · rueda = scroll vertical · `Shift + rueda` = horizontal · arrastrar el fondo = moverte ·
  botones − / + / **Ajustar** / 50%. Si arrastras un elemento cerca del borde, la vista se desplaza sola.
- **Panel ajustable con el mouse:** la **barrita de abajo del área de trabajo** cambia su altura.
  El **divisor** entre la escena y Capas se arrastra para cambiar su ancho; con ◀▶ o doble clic contraes/expandes Capas. Se recuerda al recargar.
- **Rotar y espejo:** al seleccionar un elemento aparece un **círculo ⟳ arriba**: arrástralo para girar (`Shift` = de 15° en 15°, se pega solo a 0°/90°/180°).
  Debajo aparece una barrita con **⇋ espejo horizontal**, **⇵ espejo vertical** y **0°** (quitar rotación). También en Propiedades.
- **🗣️ Voz IA (texto a voz):** pestaña nueva en *Añadir elemento*, con dos motores:
  - **🐟 Fish Audio (tus voces):** voces clonadas o de la biblioteca de fish.audio.
    1. Crea una cuenta en fish.audio, crea/clona tu voz (sube 15–60 s de audio limpio, **con permiso del dueño de la voz**).
    2. Copia el **ID de la voz** (está en la URL de la voz o con el botón de copiar) y tu **API key** (sección API/desarrolladores).
    3. En LiveDrop → Voz IA → **⚙️ Configurar Fish Audio**: pega la API key (se guarda SOLO en tu navegador) y añade tus voces
       con nombre + ID (o la URL), o pulsa **📥 Cargar mis voces**. La lista de voces la ven todos los mods de la sala; la key no.
    4. Modelo recomendado: **S3 Pro · gratis**. Velocidad de 0.5× a 2×.
    - **¿Sale "el navegador bloqueó la conexión"?** Crea el intermediario gratis con `fish-proxy-worker.js`
      (instrucciones dentro del archivo: Cloudflare → Workers → pegar → Deploy) y pega su URL en "¿No conecta?".
  - **💻 Piper (gratis, en tu PC):** voces de stock que se generan en tu computadora (se descargan una vez, 20–120 MB).
  - Escribes el texto, **▶ Probar voz**, y **Añadir**. Se comporta como un audio; con *Mostrar el texto* también se ve como subtítulo.
    En Propiedades puedes cambiar texto, voz o velocidad y pulsar **🔄 Regenerar voz**.
- **Deshacer / Rehacer:** `Ctrl+Z` y `Ctrl+Y` (o los botones ↶ ↷), también después de borrar algo o meterlo a la escena.
- **Atajos:** flechas para mover (`Shift` ×10) · `H` mostrar/ocultar · `Supr` eliminar · `Ctrl+D` duplicar · `Esc` dos veces oculta TODO (botón de pánico).
- **⏹️ Stop (audios, videos y voces IA):** en *Capas*, el botón ⏹️ detiene el elemento y hace que **no se reproduzca solo** al arrastrarlo a la escena; lo inicias tú con ▶️ cuando quieras. Se quita pulsándolo otra vez. También puedes marcar *⏹️ No reproducir al arrastrar* al añadirlo.
- **Al terminar, volver a la espera:** cuando un meme termina, se desvanece y regresa solo a la zona de espera. Las **voces IA** no: se quedan en la escena al terminar (usa ⏹️ para controlarlas).
- **🎧 Escuchar:** por defecto tu panel está en silencio para que no escuches el audio dos veces.

## Notas

- **URLs directas:** deben terminar en el archivo (`.mp4`, `.webm`, `.gif`, `.mp3`…). Los enlaces de páginas de YouTube o TikTok no sirven.
  Los links de Discord CDN caducan.
- **Subir archivos locales:** en modo gratuito se guardan dentro de Realtime Database (máx. ~7 MB por archivo;
  la capa gratuita incluye 1 GB guardado). Para archivos más grandes, usa una URL directa o Firebase Storage.
- **Ahorro de descargas:** cada PC (panel o OBS) guarda en su caché los archivos subidos y los descarga **una sola vez**, aunque se recargue. Las descargas van de una en una y primero lo que está en la escena. El plan gratis de Firebase incluye 10 GB/mes de descargas: revisa *Realtime Database → Uso* de vez en cuando y borra los memes que ya no uses.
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
