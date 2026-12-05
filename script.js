const menuToggle = document.querySelector(".menu-toggle");
const mainNav = document.querySelector("#main-nav");

document.querySelector("#year").textContent = new Date().getFullYear();

if (menuToggle && mainNav) {
  const closeMenu = () => {
    menuToggle.setAttribute("aria-expanded", "false");
    mainNav.classList.remove("is-open");
  };

  menuToggle.addEventListener("click", () => {
    const isOpen = menuToggle.getAttribute("aria-expanded") === "true";
    menuToggle.setAttribute("aria-expanded", String(!isOpen));
    mainNav.classList.toggle("is-open", !isOpen);
  });

  mainNav.querySelectorAll("a").forEach((link) => link.addEventListener("click", closeMenu));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenu();
  });
}

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const { gsap, ScrollTrigger, Lenis } = window;

if (!reduceMotion && gsap) {
  if (ScrollTrigger) gsap.registerPlugin(ScrollTrigger);

  let lenis;
  if (Lenis) {
    lenis = new Lenis({
      duration: 1.15,
      smoothWheel: true,
      wheelMultiplier: 0.85,
      touchMultiplier: 1.1,
    });

    if (ScrollTrigger) lenis.on("scroll", ScrollTrigger.update);
    gsap.ticker.add((time) => lenis.raf(time * 1000));
    gsap.ticker.lagSmoothing(0);
  }

  const loader = document.querySelector(".page-loader");
  document.body.classList.add("motion-ready");

  gsap.set(".site-header", { y: -24, opacity: 0 });
  gsap.set(".hero-kicker, .hero-description, .hero-actions, .social-proof, .hero-bottom", {
    y: 22,
    opacity: 0,
  });
  gsap.set(".title-line", {
    yPercent: 120,
    rotateX: -38,
    scale: 0.94,
    opacity: 0,
    filter: "blur(16px)",
    transformPerspective: 700,
  });
  gsap.set(".project-card-main", {
    scale: 0.72,
    rotateY: -18,
    rotateX: 9,
    y: 60,
    opacity: 0,
    filter: "blur(14px)",
    transformPerspective: 1000,
  });
  gsap.set(".float-card, .orbit-node, .stage-ring", { opacity: 0, scale: 0.65 });

  const intro = gsap.timeline({ defaults: { ease: "power4.out" } });
  intro
    .to(".loader-track span", { scaleX: 1, duration: 0.8, ease: "power2.inOut" })
    .to(loader, { yPercent: -105, duration: 0.95, ease: "expo.inOut" }, "+=0.1")
    .to(".site-header", { y: 0, opacity: 1, duration: 0.75 }, "-=0.57")
    .to(".hero-kicker", { y: 0, opacity: 1, duration: 0.7 }, "-=0.48")
    .to(".title-line", {
      yPercent: 0,
      rotateX: 0,
      scale: 1,
      opacity: 1,
      filter: "blur(0px)",
      duration: 1.1,
      stagger: 0.12,
      ease: "expo.out",
    }, "-=0.38")
    .to(".hero-description", { y: 0, opacity: 1, duration: 0.7 }, "-=0.55")
    .to(".hero-actions", { y: 0, opacity: 1, duration: 0.65 }, "-=0.48")
    .to(".social-proof", { y: 0, opacity: 1, duration: 0.6 }, "-=0.42")
    .to(".project-card-main", {
      scale: 1,
      rotateY: 0,
      rotateX: 0,
      y: 0,
      opacity: 1,
      filter: "blur(0px)",
      duration: 1.35,
      ease: "back.out(1.25)",
    }, "-=1.28")
    .to(".stage-ring", { opacity: 1, scale: 1, duration: 1.15, stagger: 0.1 }, "-=1.1")
    .to(".float-card", { opacity: 1, scale: 1, duration: 0.65, stagger: 0.12, ease: "back.out(1.7)" }, "-=0.72")
    .to(".orbit-node", { opacity: 1, scale: 1, duration: 0.4, stagger: 0.08 }, "-=0.5")
    .to(".hero-bottom", { y: 0, opacity: 1, duration: 0.6 }, "-=0.45");

  gsap.to(".project-card-main", {
    yPercent: -1.5,
    duration: 3.2,
    ease: "sine.inOut",
    yoyo: true,
    repeat: -1,
    delay: 3.2,
  });
  gsap.to(".message-card", {
    y: -10,
    duration: 3.8,
    ease: "sine.inOut",
    yoyo: true,
    repeat: -1,
    delay: 2.7,
  });
  gsap.to(".match-card", {
    y: 9,
    duration: 4.1,
    ease: "sine.inOut",
    yoyo: true,
    repeat: -1,
    delay: 3,
  });
  gsap.to(".stage-ring-outer", { rotate: 360, duration: 90, repeat: -1, ease: "none" });
  gsap.to(".stage-ring-inner", { rotate: -360, duration: 115, repeat: -1, ease: "none" });

  if (ScrollTrigger) {
    gsap.utils.toArray(".reveal").forEach((element) => {
      gsap.from(element, {
        y: 35,
        opacity: 0,
        filter: "blur(7px)",
        duration: 0.9,
        ease: "power3.out",
        scrollTrigger: {
          trigger: element,
          start: "top 88%",
          once: true,
        },
      });
    });

    gsap.to(".visual-orbit-a", {
      rotate: 28,
      scale: 1.1,
      ease: "none",
      scrollTrigger: {
        trigger: ".manifesto-visual",
        start: "top bottom",
        end: "bottom top",
        scrub: 1,
      },
    });
    gsap.to(".visual-orbit-b", {
      rotate: -25,
      scale: 0.9,
      ease: "none",
      scrollTrigger: {
        trigger: ".manifesto-visual",
        start: "top bottom",
        end: "bottom top",
        scrub: 1.2,
      },
    });
    gsap.to(".join-orb-one", {
      y: 80,
      x: 45,
      ease: "none",
      scrollTrigger: {
        trigger: ".join",
        start: "top bottom",
        end: "bottom top",
        scrub: 1,
      },
    });
  }

  const stage = document.querySelector(".hero-stage");
  const mainCard = document.querySelector(".project-card-main");
  if (stage && mainCard && window.matchMedia("(pointer: fine)").matches) {
    const moveX = gsap.quickTo(mainCard, "x", { duration: 0.7, ease: "power3.out" });
    const moveY = gsap.quickTo(mainCard, "y", { duration: 0.7, ease: "power3.out" });

    stage.addEventListener("pointermove", (event) => {
      const bounds = stage.getBoundingClientRect();
      const x = (event.clientX - bounds.left) / bounds.width - 0.5;
      const y = (event.clientY - bounds.top) / bounds.height - 0.5;
      moveX(x * 13);
      moveY(y * 10);
    });
    stage.addEventListener("pointerleave", () => {
      moveX(0);
      moveY(0);
    });
  }

  const signalTrack = document.querySelector(".signal-track");
  if (signalTrack) {
    gsap.to(signalTrack, {
      xPercent: -18,
      duration: 18,
      ease: "none",
      repeat: -1,
    });
  }
}
async function createAuthSession(userId, req) {
  const [result] = await db.execute(
    `INSERT INTO sesiones
    (id_usuario, direccion_ip, agente_usuario, estado)
    VALUES (?, ?, ?, 'activa')`,
    [
      userId,
      req.ip,
      req.get('user-agent') || 'Desconocido'
    ]
  );

  return result.insertId;
}

app.get('/api/sessions', auth, asyncRoute(async (req, res) => {
  const [rows] = await db.execute(
    `SELECT id_sesion, fecha_inicio, fecha_fin,
    direccion_ip, agente_usuario, estado
    FROM sesiones
    WHERE id_usuario = ?
    ORDER BY fecha_inicio DESC
    LIMIT 50`,
    [req.user.id]
  );

  res.json(rows);
}));