import { Entity, Material, MeshRenderer, TextShape, Transform, VisibilityComponent, engine } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'

function box(position: Vector3, color: Color4, parent?: Entity): Entity {
  const entity = engine.addEntity()
  Transform.create(entity, { position, parent })
  MeshRenderer.setBox(entity)
  Material.setPbrMaterial(entity, { albedoColor: color })
  return entity
}

function label(position: Vector3, text: string) {
  const entity = engine.addEntity()
  Transform.create(entity, { position })
  TextShape.create(entity, { text, fontSize: 3, textColor: Color4.Black() })
}

export function main() {
  // Reference: no VisibilityComponent, always drawn, shows the scene loaded.
  box(Vector3.create(5, 1, 9), Color4.Gray())
  label(Vector3.create(5, 2.4, 9), 'reference\nno VisibilityComponent')

  // Parent: VisibilityComponent with only propagateToChildren, visible left unset.
  // The protocol default for an unset visible is true, so the parent and its child must be drawn.
  const parent = box(Vector3.create(10, 1, 9), Color4.Green())
  VisibilityComponent.create(parent, { propagateToChildren: true })
  label(Vector3.create(10, 3.8, 9), 'parent: { propagateToChildren: true }\nchild on top')

  // Child: no VisibilityComponent of its own, so it takes the parent's through propagation.
  box(Vector3.create(0, 1.4, 0), Color4.Yellow(), parent)

  console.log('[unset-visible] parent VisibilityComponent', JSON.stringify(VisibilityComponent.get(parent)))
}
