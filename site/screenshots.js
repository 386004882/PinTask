'use strict';

for (const figure of document.querySelectorAll('[data-screenshot]')) {
  const preview = figure.querySelector('.preview');
  const caption = figure.querySelector('figcaption');
  const image = new Image();
  image.alt = caption.textContent;
  image.decoding = 'async';
  image.addEventListener('load', () => {
    preview.replaceChildren(image);
    preview.classList.add('has-image');
  }, { once: true });
  if (location.protocol !== 'file:') {
    void fetch(figure.dataset.screenshot, { method: 'HEAD' }).then(response => {
      if (response.ok && response.headers.get('content-type')?.startsWith('image/')) {
        image.src = figure.dataset.screenshot;
      }
    }).catch(error => console.warn('PinTask screenshot unavailable', error));
  } else {
    image.src = figure.dataset.screenshot;
  }
}
