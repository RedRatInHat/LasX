//! Desktop pixels stay inside Windows Composition. Only the background sprite
//! carries the blur effect, below the WebView. All calls run on the UI thread.
use std::cell::RefCell;
use windows::{
    core::{implement, Interface, Result, GUID, HSTRING, PCWSTR},
    Foundation::{IPropertyValue, PropertyValue},
    Graphics::Effects::{
        IGraphicsEffect, IGraphicsEffectSource, IGraphicsEffectSource_Impl, IGraphicsEffect_Impl,
    },
    System::{DispatcherQueue, DispatcherQueueController},
    Win32::{
        Foundation::{E_INVALIDARG, HWND},
        Graphics::{
            Direct2D::CLSID_D2D1GaussianBlur,
            Dwm::{DwmSetWindowAttribute, DWMWA_USE_HOSTBACKDROPBRUSH},
        },
        System::WinRT::{
            Composition::ICompositorDesktopInterop, CreateDispatcherQueueController,
            DispatcherQueueOptions, Graphics::Direct2D::*, DQTAT_COM_STA, DQTYPE_THREAD_CURRENT,
        },
    },
    UI::Composition::{
        CompositionEffectBrush, CompositionEffectSourceParameter, Compositor,
        Desktop::DesktopWindowTarget, SpriteVisual,
    },
};

// Composition accepts Direct2D effect descriptions through this WinRT interface.
// Expose only the standard deviation as an animatable scalar.
#[implement(IGraphicsEffect, IGraphicsEffectSource, IGraphicsEffectD2D1Interop)]
struct Gaussian(CompositionEffectSourceParameter);

impl IGraphicsEffectSource_Impl for Gaussian_Impl {}
impl IGraphicsEffect_Impl for Gaussian_Impl {
    fn Name(&self) -> Result<HSTRING> {
        Ok("Blur".into())
    }
    fn SetName(&self, _: &HSTRING) -> Result<()> {
        Err(E_INVALIDARG.into())
    }
}

impl IGraphicsEffectD2D1Interop_Impl for Gaussian_Impl {
    fn GetEffectId(&self) -> Result<GUID> {
        Ok(CLSID_D2D1GaussianBlur)
    }
    fn GetNamedPropertyMapping(
        &self,
        name: &PCWSTR,
        index: *mut u32,
        mapping: *mut GRAPHICS_EFFECT_PROPERTY_MAPPING,
    ) -> Result<()> {
        if name.is_null()
            || index.is_null()
            || mapping.is_null()
            || unsafe { name.to_string() }.ok().as_deref() != Some("Amount")
        {
            return Err(E_INVALIDARG.into());
        }
        unsafe {
            *index = 0;
            *mapping = GRAPHICS_EFFECT_PROPERTY_MAPPING_DIRECT;
        }
        Ok(())
    }
    fn GetPropertyCount(&self) -> Result<u32> {
        Ok(3)
    }
    fn GetProperty(&self, index: u32) -> Result<IPropertyValue> {
        match index {
            0 => PropertyValue::CreateSingle(0.0)?.cast(),
            1 | 2 => PropertyValue::CreateUInt32(1)?.cast(), // balanced, hard edges
            _ => Err(E_INVALIDARG.into()),
        }
    }
    fn GetSource(&self, index: u32) -> Result<IGraphicsEffectSource> {
        if index == 0 {
            self.0.cast()
        } else {
            Err(E_INVALIDARG.into())
        }
    }
    fn GetSourceCount(&self) -> Result<u32> {
        Ok(1)
    }
}

struct Scene {
    window: HWND,
    visual: SpriteVisual,
    brush: CompositionEffectBrush,
    _target: DesktopWindowTarget,
    _compositor: Compositor,
}

thread_local! {
    // A DispatcherQueue, when needed, belongs to the thread, not to one show/hide cycle.
    static QUEUE: RefCell<Option<DispatcherQueueController>> = const { RefCell::new(None) };
    static SCENE: RefCell<Option<Scene>> = const { RefCell::new(None) };
}

impl Scene {
    fn new(window: HWND) -> Result<Self> {
        if DispatcherQueue::GetForCurrentThread().is_err() {
            let queue = unsafe {
                CreateDispatcherQueueController(DispatcherQueueOptions {
                    dwSize: std::mem::size_of::<DispatcherQueueOptions>() as u32,
                    threadType: DQTYPE_THREAD_CURRENT,
                    apartmentType: DQTAT_COM_STA,
                })?
            };
            QUEUE.with(|cell| cell.replace(Some(queue)));
        }
        let enabled = 1i32;
        unsafe {
            DwmSetWindowAttribute(
                window,
                DWMWA_USE_HOSTBACKDROPBRUSH,
                (&enabled as *const i32).cast(),
                4,
            )?
        };
        let comp = Compositor::new()?;
        let source = HSTRING::from("Background");
        let effect: IGraphicsEffect =
            Gaussian(CompositionEffectSourceParameter::Create(&source)?).into();
        let props: windows_collections::IIterable<HSTRING> =
            vec![HSTRING::from("Blur.Amount")].into();
        let brush = comp
            .CreateEffectFactoryWithProperties(&effect, &props)?
            .CreateBrush()?;
        brush.SetSourceParameter(&source, &comp.CreateHostBackdropBrush()?)?;
        let visual = comp.CreateSpriteVisual()?;
        let mut size = visual.RelativeSizeAdjustment()?;
        size.x = 1.0;
        size.y = 1.0;
        visual.SetRelativeSizeAdjustment(size)?;
        visual.SetBrush(&brush)?;
        visual.SetOpacity(0.0)?;
        let interop: ICompositorDesktopInterop = comp.cast()?;
        let target = unsafe { interop.CreateDesktopWindowTarget(window, false)? };
        target.SetRoot(&visual)?;
        Ok(Self {
            window,
            visual,
            brush,
            _target: target,
            _compositor: comp,
        })
    }
}

pub fn set(window: HWND, amount: f32) -> Result<()> {
    SCENE.with(|cell| {
        let mut slot = cell
            .try_borrow_mut()
            .map_err(|_| windows::core::Error::from(E_INVALIDARG))?;
        if slot.as_ref().is_none_or(|scene| scene.window != window) {
            if amount == 0.0 {
                return Ok(());
            }
            *slot = Some(Scene::new(window)?);
        }
        let scene = slot.as_ref().unwrap();
        scene
            .brush
            .Properties()?
            .InsertScalar(&HSTRING::from("Blur.Amount"), amount * 24.0)?;
        // Host backdrops can start slightly frosted. Crossfade the last part to clear.
        scene.visual.SetOpacity((amount * 4.0).min(1.0))
    })
}

pub fn release(window: HWND) {
    SCENE.with(|cell| {
        if let Ok(mut scene) = cell.try_borrow_mut() {
            if scene.as_ref().is_some_and(|s| s.window == window) {
                scene.take();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the Windows desktop compositor"]
    fn composition_tracks_fractional_strength_and_clear() -> Result<()> {
        use windows::{core::w, Win32::UI::WindowsAndMessaging::*};
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_NOREDIRECTIONBITMAP,
                w!("STATIC"),
                w!("NexQ compositor test"),
                WS_POPUP,
                0,
                0,
                160,
                100,
                None,
                None,
                None,
                None,
            )?
        };
        let result = (|| {
            for value in [0.0, 0.117, 0.431, 0.812, 1.0, 0.0] {
                set(hwnd, value)?;
                SCENE.with(|slot| {
                    if let Some(scene) = slot.borrow().as_ref() {
                        let mut sigma = -1.0;
                        scene
                            .brush
                            .Properties()?
                            .TryGetScalar(&HSTRING::from("Blur.Amount"), &mut sigma)?;
                        assert!((sigma - value * 24.0).abs() < 0.001);
                        assert_eq!(scene.visual.Opacity()?, (value * 4.0).min(1.0));
                    } else {
                        assert_eq!(value, 0.0);
                    }
                    Ok::<_, windows::core::Error>(())
                })?;
            }
            Ok(())
        })();
        release(hwnd);
        unsafe {
            DestroyWindow(hwnd)?;
        }
        result
    }
}
